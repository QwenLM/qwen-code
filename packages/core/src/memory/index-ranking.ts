/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MemoryUsage } from './usage-ledger.js';
import type { ScannedAutoMemoryDocument } from './structured-scan.js';

export function rankPrivateIndex(
  docs: ScannedAutoMemoryDocument[],
  entries: ReadonlyMap<string, MemoryUsage>,
  now = Date.now(),
) {
  const day = 86400000;
  const read = [];
  const recent = [];
  const rest = [];
  for (const doc of docs) {
    const usage = entries.get(doc.relativePath);
    if (doc.relativePath.startsWith('imported/')) rest.push(doc);
    else if (usage?.readCount) {
      const days = Math.max(0, Math.floor((now - usage.lastReadAt) / day));
      read.push({
        doc,
        score: usage.readCount / (1 + days / 30),
        last: usage.lastReadAt,
      });
    } else if (recent.length < 30 && now - doc.mtimeMs <= 14 * day)
      recent.push(doc);
    else rest.push(doc);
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
    if (index % 5 === 0 && i < recent.length) ranked.push(recent[i++]!);
  }
  return [...ranked, ...recent.slice(i), ...rest];
}
