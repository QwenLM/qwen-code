/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';

export { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';

export const AUTO_MEMORY_RECALL_METADATA = 'qwen-code:auto-memory-recall';

export function autoMemoryRecallPart(text: string): Part {
  return { text, partMetadata: { [AUTO_MEMORY_RECALL_METADATA]: true } };
}

export function isAutoMemoryRecallPart(part: Part): boolean {
  return part.partMetadata?.[AUTO_MEMORY_RECALL_METADATA] === true;
}

// Keep an empty legacy catalog distinct from a disabled catalog so a live
// session can supersede the entries it already received.
export const EMPTY_AUTO_MEMORY_CATALOG =
  '<system-reminder>\nThe auto-memory catalog is empty.\n</system-reminder>';

const AUTO_MEMORY_SNAPSHOT_PREFIX =
  'Current memory catalog (full snapshot; supersedes all earlier memory catalogs):\n';
const MAX_FORMATTED_SNAPSHOT_CACHE_ENTRIES = 4;
const formattedSnapshotCache = new Map<string, string>();

function formatAutoMemorySnapshotText(catalog: string): string {
  const cached = formattedSnapshotCache.get(catalog);
  if (cached !== undefined) {
    formattedSnapshotCache.delete(catalog);
    formattedSnapshotCache.set(catalog, cached);
    return cached;
  }
  const formatted = AUTO_MEMORY_SNAPSHOT_PREFIX + catalog;
  if (formattedSnapshotCache.size >= MAX_FORMATTED_SNAPSHOT_CACHE_ENTRIES) {
    const oldestKey = formattedSnapshotCache.keys().next().value;
    if (oldestKey !== undefined) {
      formattedSnapshotCache.delete(oldestKey);
    }
  }
  formattedSnapshotCache.set(catalog, formatted);
  return formatted;
}

/** @internal Test helper exposing bounded LRU cache keys in insertion/LRU order. */
export function getFormattedSnapshotCacheKeysForTesting(): string[] {
  return Array.from(formattedSnapshotCache.keys());
}

/** @internal Test helper resetting the formatted snapshot LRU cache. */
export function resetFormattedSnapshotCacheForTesting(): void {
  formattedSnapshotCache.clear();
}

/**
 * The newest marked catalog snapshot in `contents`, scanning back to the last
 * entry that carries one. Shared by the live request path and transcript
 * replay so both dedupe against the exact same part.
 */
export function findLatestAutoMemorySnapshot(
  contents: readonly Content[],
  pending?: Content,
): Part | undefined {
  if (pending) {
    const pendingLatest = pending.parts?.findLast(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
    );
    if (pendingLatest) return pendingLatest;
  }
  for (let i = contents.length - 1; i >= 0; i--) {
    const latest = contents[i].parts?.findLast(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
    );
    if (latest) return latest;
  }
  return undefined;
}

export function getAutoMemorySnapshot(
  contents: readonly Content[],
  catalog: string,
  pending?: Content,
): Part | undefined {
  if (!catalog) return undefined;
  const latest = findLatestAutoMemorySnapshot(contents, pending);
  if (!latest && catalog === EMPTY_AUTO_MEMORY_CATALOG) return undefined;
  const text = formatAutoMemorySnapshotText(catalog);
  if (latest?.text === text) return undefined;
  return { text, partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true } };
}

export function appendAutoMemorySnapshot(
  contents: Content[],
  snapshot: Part,
): void {
  const last = contents.at(-1);
  if (last?.role === 'user') {
    contents[contents.length - 1] = {
      ...last,
      parts: [...(last.parts ?? []), snapshot],
    };
  } else {
    contents.push({ role: 'user', parts: [snapshot] });
  }
}

export function withoutAutoMemorySnapshots(contents: Content[]): Content[] {
  return contents.flatMap((content) => {
    const parts = content.parts?.filter(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true,
    );
    if (parts?.length === content.parts?.length) return [content];
    return parts?.length ? [{ ...content, parts }] : [];
  });
}

export function appendAutoMemoryContext(
  contents: Content[],
  catalog: string,
): Content[] {
  if (!catalog || catalog === EMPTY_AUTO_MEMORY_CATALOG) return contents;
  return appendRequestOnlyText(contents, catalog);
}

export function appendRequestOnlyText(
  contents: Content[],
  text: string,
): Content[] {
  const last = contents.at(-1);
  // Stored history never reproduces this text. Mark it
  // as a trailing volatile part so the provider cache passes anchor their
  // per-turn breakpoint *before* it — a breakpoint on a block no later request
  // contains can never be read back (issue #11627's invariant).
  const part: Part = {
    text,
    partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
  };
  return last?.role === 'user'
    ? [
        ...contents.slice(0, -1),
        { ...last, parts: [...(last.parts ?? []), part] },
      ]
    : [...contents, { role: 'user', parts: [part] }];
}
