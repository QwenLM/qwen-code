/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSafeModelRequestSnapshot,
  DaemonSafeRequestEntry,
} from '@qwen-code/web-shell/daemon-react-sdk';

export type RequestDiffChangeKind =
  | 'unchanged'
  | 'added'
  | 'removed'
  | 'modified';

export type RequestDiffFilter = 'all' | 'changed' | 'added' | 'removed';

export interface RequestDiffItem {
  readonly key: string;
  readonly change: RequestDiffChangeKind;
  readonly beforeEntry?: DaemonSafeRequestEntry;
  readonly afterEntry?: DaemonSafeRequestEntry;
}

export interface RequestDiffSummary {
  readonly addedCount: number;
  readonly removedCount: number;
  readonly modifiedCount: number;
  readonly unchangedCount: number;
  readonly promptTokensDelta: number | null;
  readonly cachedTokensDelta: number | null;
  readonly estimatedTokensDelta: number;
}

export interface RequestDiffResult {
  readonly baselineSeq: number;
  readonly targetSeq: number;
  readonly summary: RequestDiffSummary;
  readonly items: readonly RequestDiffItem[];
}

const FIXED_HEADER_KINDS = new Set<DaemonSafeRequestEntry['kind']>([
  'system_instruction',
  'tool_declarations',
]);

function entryMatchKey(entry: DaemonSafeRequestEntry): string {
  return `${entry.kind}:${entry.fingerprint}`;
}

function diffOrderedBody(
  before: readonly DaemonSafeRequestEntry[],
  after: readonly DaemonSafeRequestEntry[],
): RequestDiffItem[] {
  const m = before.length;
  const n = after.length;
  const dp: Uint16Array[] = Array.from(
    { length: m + 1 },
    () => new Uint16Array(n + 1),
  );

  for (let i = m - 1; i >= 0; i--) {
    const bKey = entryMatchKey(before[i]!);
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (bKey === entryMatchKey(after[j]!)) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        const down = nextRow[j]!;
        const right = row[j + 1]!;
        row[j] = down >= right ? down : right;
      }
    }
  }

  const out: RequestDiffItem[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (entryMatchKey(before[i]!) === entryMatchKey(after[j]!)) {
      out.push({
        key: `same:${before[i]!.order}:${after[j]!.order}`,
        change: 'unchanged',
        beforeEntry: before[i],
        afterEntry: after[j],
      });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({
        key: `rem:${before[i]!.order}`,
        change: 'removed',
        beforeEntry: before[i],
      });
      i += 1;
    } else {
      out.push({
        key: `add:${after[j]!.order}`,
        change: 'added',
        afterEntry: after[j],
      });
      j += 1;
    }
  }
  while (i < m) {
    out.push({
      key: `rem:${before[i]!.order}`,
      change: 'removed',
      beforeEntry: before[i],
    });
    i += 1;
  }
  while (j < n) {
    out.push({
      key: `add:${after[j]!.order}`,
      change: 'added',
      afterEntry: after[j],
    });
    j += 1;
  }
  return out;
}

export function diffSafeRequests(
  baseline: DaemonSafeModelRequestSnapshot,
  target: DaemonSafeModelRequestSnapshot,
): RequestDiffResult {
  const items: RequestDiffItem[] = [];

  for (const fixedKind of FIXED_HEADER_KINDS) {
    const beforeSlot = baseline.entries.find((e) => e.kind === fixedKind);
    const afterSlot = target.entries.find((e) => e.kind === fixedKind);
    if (!beforeSlot && !afterSlot) continue;
    if (beforeSlot && afterSlot) {
      items.push({
        key: `slot:${fixedKind}`,
        change:
          beforeSlot.fingerprint === afterSlot.fingerprint
            ? 'unchanged'
            : 'modified',
        beforeEntry: beforeSlot,
        afterEntry: afterSlot,
      });
    } else if (beforeSlot) {
      items.push({
        key: `slot:${fixedKind}:rem`,
        change: 'removed',
        beforeEntry: beforeSlot,
      });
    } else if (afterSlot) {
      items.push({
        key: `slot:${fixedKind}:add`,
        change: 'added',
        afterEntry: afterSlot,
      });
    }
  }

  const beforeBody = baseline.entries.filter(
    (e) => !FIXED_HEADER_KINDS.has(e.kind),
  );
  const afterBody = target.entries.filter(
    (e) => !FIXED_HEADER_KINDS.has(e.kind),
  );
  items.push(...diffOrderedBody(beforeBody, afterBody));

  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let unchangedCount = 0;
  for (const item of items) {
    if (item.change === 'added') addedCount += 1;
    else if (item.change === 'removed') removedCount += 1;
    else if (item.change === 'modified') modifiedCount += 1;
    else unchangedCount += 1;
  }

  const bPrompt = baseline.reportedUsage?.promptTokens;
  const tPrompt = target.reportedUsage?.promptTokens;
  const bCached = baseline.reportedUsage?.cachedTokens;
  const tCached = target.reportedUsage?.cachedTokens;

  return {
    baselineSeq: baseline.seq,
    targetSeq: target.seq,
    summary: {
      addedCount,
      removedCount,
      modifiedCount,
      unchangedCount,
      promptTokensDelta:
        typeof bPrompt === 'number' && typeof tPrompt === 'number'
          ? tPrompt - bPrompt
          : null,
      cachedTokensDelta:
        typeof bCached === 'number' && typeof tCached === 'number'
          ? tCached - bCached
          : null,
      estimatedTokensDelta:
        target.estimatedTotalTokens - baseline.estimatedTotalTokens,
    },
    items,
  };
}

export function filterRequestDiffItems(
  items: readonly RequestDiffItem[],
  filter: RequestDiffFilter,
): readonly RequestDiffItem[] {
  if (filter === 'all') return items;
  if (filter === 'changed') {
    return items.filter((item) => item.change !== 'unchanged');
  }
  return items.filter((item) => item.change === filter);
}

export function locateChangedItemIndices(
  items: readonly RequestDiffItem[],
): readonly number[] {
  const indices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.change !== 'unchanged') {
      indices.push(i);
    }
  }
  return indices;
}
