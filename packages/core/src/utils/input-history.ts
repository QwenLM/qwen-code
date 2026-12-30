/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MAX_INPUT_HISTORY_ENTRIES = 100;
export const MAX_INPUT_HISTORY_ENTRY_CHARS = 32_768;
export const MAX_PINNED_INPUT_HISTORY_ENTRIES = 30;
export const PROTECTED_RECENT_INPUT_HISTORY_ENTRIES = 30;
export const FREQUENT_INPUT_HISTORY_MIN_COUNT = 2;
export const FREQUENT_INPUT_HISTORY_MAX_ITEMS = 5;
export const INPUT_HISTORY_FRECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

export interface InputHistoryItem {
  text: string;
  count: number;
  lastUsedAt: number;
  pinned?: boolean;
  pinnedAt?: number;
}

export type InputHistoryMatchSection =
  | 'pinned'
  | 'frequent'
  | 'recent'
  | 'search';

export interface RankedInputHistoryMatch {
  item: InputHistoryItem;
  section: InputHistoryMatchSection;
}

export interface RankInputHistoryOptions {
  hideBareSlash?: boolean;
  now?: number;
}

export function isBareSlashCommand(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('/') && !/\s/.test(trimmed);
}

export function computeInputHistoryFrecency(
  item: Pick<InputHistoryItem, 'count' | 'lastUsedAt'>,
  now = Date.now(),
): number {
  const safeCount = Math.max(1, Math.floor(item.count));
  if (!Number.isFinite(item.lastUsedAt) || item.lastUsedAt <= 0) {
    return safeCount * 0.25;
  }
  const ageMs = Math.max(0, now - item.lastUsedAt);
  const decay = Math.pow(0.5, ageMs / INPUT_HISTORY_FRECENCY_HALF_LIFE_MS);
  return safeCount * decay;
}

export function sanitizeInputHistoryItem(
  raw: unknown,
): InputHistoryItem | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS
    ) {
      return null;
    }
    return {
      text: trimmed,
      count: 1,
      lastUsedAt: 0,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record['text'] !== 'string') return null;
  const trimmed = record['text'].trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INPUT_HISTORY_ENTRY_CHARS) {
    return null;
  }
  const rawCount = record['count'];
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 1
      ? Math.floor(rawCount)
      : 1;
  const rawLastUsedAt = record['lastUsedAt'];
  const lastUsedAt =
    typeof rawLastUsedAt === 'number' &&
    Number.isFinite(rawLastUsedAt) &&
    rawLastUsedAt >= 0
      ? Math.floor(rawLastUsedAt)
      : 0;
  const pinned = record['pinned'] === true;
  const rawPinnedAt = record['pinnedAt'];
  const pinnedAt =
    pinned &&
    typeof rawPinnedAt === 'number' &&
    Number.isFinite(rawPinnedAt) &&
    rawPinnedAt >= 0
      ? Math.floor(rawPinnedAt)
      : undefined;

  return {
    text: trimmed,
    count,
    lastUsedAt,
    ...(pinned ? { pinned: true } : {}),
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
  };
}

export function pruneInputHistoryItems(
  itemsOldestFirst: readonly InputHistoryItem[],
  now = Date.now(),
  maxRegularEntries = MAX_INPUT_HISTORY_ENTRIES,
  maxPinnedEntries = MAX_PINNED_INPUT_HISTORY_ENTRIES,
  protectedRecentEntries = PROTECTED_RECENT_INPUT_HISTORY_ENTRIES,
  protectedText?: string,
): InputHistoryItem[] {
  const pinnedIndexed: Array<{ item: InputHistoryItem; index: number }> = [];
  const regularIndexed: Array<{ item: InputHistoryItem; index: number }> = [];

  for (let index = 0; index < itemsOldestFirst.length; index++) {
    const item = itemsOldestFirst[index]!;
    if (item.pinned === true) {
      pinnedIndexed.push({ item, index });
    } else {
      regularIndexed.push({ item, index });
    }
  }

  const keptIndices = new Set<number>();

  if (pinnedIndexed.length <= maxPinnedEntries) {
    for (const entry of pinnedIndexed) keptIndices.add(entry.index);
  } else {
    const sortedPinned = [...pinnedIndexed].sort((a, b) => {
      const timeA = a.item.pinnedAt ?? a.item.lastUsedAt;
      const timeB = b.item.pinnedAt ?? b.item.lastUsedAt;
      if (timeA !== timeB) return timeA - timeB;
      return a.index - b.index;
    });
    const toKeep = sortedPinned.slice(sortedPinned.length - maxPinnedEntries);
    for (const entry of toKeep) keptIndices.add(entry.index);
  }

  if (regularIndexed.length <= maxRegularEntries) {
    for (const entry of regularIndexed) keptIndices.add(entry.index);
  } else {
    const protectedCount = Math.min(
      Math.max(0, protectedRecentEntries),
      maxRegularEntries,
      regularIndexed.length,
    );
    const splitIndex = regularIndexed.length - protectedCount;
    const protectedSlice = regularIndexed.slice(splitIndex);
    let evictableSlice = regularIndexed.slice(0, splitIndex);
    for (const entry of protectedSlice) keptIndices.add(entry.index);

    let remainingRegularBudget = maxRegularEntries - protectedSlice.length;
    if (protectedText !== undefined && remainingRegularBudget > 0) {
      const exemptEntry = evictableSlice.find(
        (entry) => entry.item.text === protectedText,
      );
      if (exemptEntry) {
        keptIndices.add(exemptEntry.index);
        remainingRegularBudget -= 1;
        evictableSlice = evictableSlice.filter(
          (entry) => entry.index !== exemptEntry.index,
        );
      }
    }
    if (remainingRegularBudget > 0) {
      const scored = evictableSlice.map((entry) => ({
        ...entry,
        score: computeInputHistoryFrecency(entry.item, now),
      }));
      scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return a.index - b.index;
      });
      const keptEvictable = scored.slice(
        Math.max(0, scored.length - remainingRegularBudget),
      );
      for (const entry of keptEvictable) keptIndices.add(entry.index);
    }
  }

  const result: InputHistoryItem[] = [];
  for (let index = 0; index < itemsOldestFirst.length; index++) {
    if (keptIndices.has(index)) {
      result.push(itemsOldestFirst[index]!);
    }
  }
  return result;
}

/**
 * Normalizes raw entries into oldest-to-newest deduplicated items while merging
 * duplicate counts/metadata and applying pinned + frecency eviction limits.
 */
export function normalizeInputHistoryItems(
  rawItems: readonly unknown[],
  now = Date.now(),
  maxRegularEntries = MAX_INPUT_HISTORY_ENTRIES,
): InputHistoryItem[] {
  const byText = new Map<string, InputHistoryItem>();
  for (const raw of rawItems) {
    const sanitized = sanitizeInputHistoryItem(raw);
    if (!sanitized) continue;
    const existing = byText.get(sanitized.text);
    if (existing) {
      byText.delete(sanitized.text);
      const pinned = existing.pinned === true || sanitized.pinned === true;
      const pinnedAt = pinned
        ? Math.max(existing.pinnedAt ?? 0, sanitized.pinnedAt ?? 0) || undefined
        : undefined;
      byText.set(sanitized.text, {
        text: sanitized.text,
        count: existing.count + sanitized.count,
        lastUsedAt: Math.max(existing.lastUsedAt, sanitized.lastUsedAt),
        ...(pinned ? { pinned: true } : {}),
        ...(pinnedAt !== undefined ? { pinnedAt } : {}),
      });
    } else {
      byText.set(sanitized.text, sanitized);
    }
  }
  return pruneInputHistoryItems([...byText.values()], now, maxRegularEntries);
}

export function rankInputHistoryMatches(
  itemsOldestFirst: readonly InputHistoryItem[],
  query: string,
  options: RankInputHistoryOptions = {},
): RankedInputHistoryMatch[] {
  const { hideBareSlash = false, now = Date.now() } = options;
  const visible: Array<{
    item: InputHistoryItem;
    index: number;
    score: number;
  }> = [];

  for (let index = 0; index < itemsOldestFirst.length; index++) {
    const item = itemsOldestFirst[index]!;
    if (
      hideBareSlash &&
      item.pinned !== true &&
      isBareSlashCommand(item.text)
    ) {
      continue;
    }
    visible.push({
      item,
      index,
      score: computeInputHistoryFrecency(item, now),
    });
  }

  const trimmedQuery = query.trim();
  if (trimmedQuery.length === 0) {
    const pinned = visible
      .filter((entry) => entry.item.pinned === true)
      .sort((a, b) => {
        const timeA = a.item.pinnedAt ?? a.item.lastUsedAt;
        const timeB = b.item.pinnedAt ?? b.item.lastUsedAt;
        if (timeA !== timeB) return timeB - timeA;
        if (a.score !== b.score) return b.score - a.score;
        return b.index - a.index;
      });

    const frequent = visible
      .filter(
        (entry) =>
          entry.item.pinned !== true &&
          entry.item.count >= FREQUENT_INPUT_HISTORY_MIN_COUNT,
      )
      .sort((a, b) => {
        if (a.score !== b.score) return b.score - a.score;
        return b.index - a.index;
      })
      .slice(0, FREQUENT_INPUT_HISTORY_MAX_ITEMS);

    const surfacedIndices = new Set<number>([
      ...pinned.map((entry) => entry.index),
      ...frequent.map((entry) => entry.index),
    ]);

    const recent = visible
      .filter((entry) => !surfacedIndices.has(entry.index))
      .sort((a, b) => b.index - a.index);

    return [
      ...pinned.map(
        (entry): RankedInputHistoryMatch => ({
          item: entry.item,
          section: 'pinned',
        }),
      ),
      ...frequent.map(
        (entry): RankedInputHistoryMatch => ({
          item: entry.item,
          section: 'frequent',
        }),
      ),
      ...recent.map(
        (entry): RankedInputHistoryMatch => ({
          item: entry.item,
          section: 'recent',
        }),
      ),
    ];
  }

  const normalizedQuery = trimmedQuery.toLowerCase();
  const rawTokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const collapsedQuery = rawTokens.join(' ');
  const tokens = [...new Set(rawTokens)];
  const matched: Array<{
    item: InputHistoryItem;
    index: number;
    score: number;
    tier: number;
  }> = [];

  for (const entry of visible) {
    const lowerText = entry.item.text.toLowerCase();
    if (!tokens.every((token) => lowerText.includes(token))) {
      continue;
    }
    const tier = lowerText.startsWith(collapsedQuery)
      ? 3
      : lowerText.includes(collapsedQuery)
        ? 2
        : 1;
    matched.push({ ...entry, tier });
  }

  matched.sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    const pinDiff = (b.item.pinned ? 1 : 0) - (a.item.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    if (a.score !== b.score) return b.score - a.score;
    return b.index - a.index;
  });

  return matched.map(
    (entry): RankedInputHistoryMatch => ({
      item: entry.item,
      section: 'search',
    }),
  );
}
