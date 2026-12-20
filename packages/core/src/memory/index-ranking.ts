/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MemoryUsage } from './usage-ledger.js';
import type { ScannedAutoMemoryDocument } from './structured-scan.js';

const DAY_MS = 86_400_000;
const DECAY_DAYS = 30;
const FRESH_WINDOW_MS = 14 * DAY_MS;
const FRESH_RESERVE = 30;
const INTERLEAVE_EVERY = 5;

export function rankPrivateIndex(
  docs: ScannedAutoMemoryDocument[],
  entries: ReadonlyMap<string, MemoryUsage>,
  now = Date.now(),
) {
  const read = [];
  const recent = [];
  const rest = [];
  const imported = [];
  for (const doc of docs) {
    const usage = entries.get(doc.relativePath);
    if (doc.relativePath.startsWith('imported/')) {
      imported.push(doc);
    } else if (
      recent.length < FRESH_RESERVE &&
      now - doc.mtimeMs <= FRESH_WINDOW_MS &&
      (!usage?.readCount || doc.mtimeMs > usage.lastReadAt)
    ) {
      recent.push(doc);
    } else if (usage?.readCount) {
      const days = Math.max(0, Math.floor((now - usage.lastReadAt) / DAY_MS));
      read.push({
        doc,
        score: usage.readCount / (1 + days / DECAY_DAYS),
        last: usage.lastReadAt,
      });
    } else {
      rest.push(doc);
    }
  }
  if (!read.length) return docs;
  read.sort(
    (a, b) =>
      b.score - a.score ||
      b.last - a.last ||
      b.doc.mtimeMs - a.doc.mtimeMs ||
      a.doc.relativePath.localeCompare(b.doc.relativePath),
  );
  // Interleave within the prefix: the character budget can cut before row 200.
  const ranked = [];
  let i = 0;
  for (const [index, { doc }] of read.entries()) {
    ranked.push(doc);
    if (index % INTERLEAVE_EVERY === 0 && i < recent.length) {
      ranked.push(recent[i++]!);
    }
  }
  return [...ranked, ...recent.slice(i), ...rest, ...imported];
}
