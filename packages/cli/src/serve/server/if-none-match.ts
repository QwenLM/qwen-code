/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function stripWeakEtagPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * Quote-aware weak comparison for `If-None-Match` (RFC 9110 §8.8.3 / §13.1.2).
 * Avoids naive comma-splitting so a quoted tag containing `,*,` cannot be
 * misparsed as a wildcard, and rejects malformed whitespace after `W/`.
 */
export function matchesIfNoneMatch(
  headerValue: string | undefined,
  etag: string,
): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const target = stripWeakEtagPrefix(etag);
  let pos = 0;
  while (pos < trimmed.length) {
    while (
      pos < trimmed.length &&
      (trimmed[pos] === ',' || trimmed[pos] === ' ' || trimmed[pos] === '\t')
    ) {
      pos += 1;
    }
    if (pos >= trimmed.length) break;
    const start = pos;
    if (trimmed.startsWith('W/', pos)) {
      pos += 2;
    }
    if (trimmed[pos] === '"') {
      const close = trimmed.indexOf('"', pos + 1);
      if (close === -1) break;
      const candidate = trimmed.slice(start, close + 1);
      pos = close + 1;
      while (
        pos < trimmed.length &&
        (trimmed[pos] === ' ' || trimmed[pos] === '\t')
      ) {
        pos += 1;
      }
      if (pos === trimmed.length || trimmed[pos] === ',') {
        if (stripWeakEtagPrefix(candidate) === target) return true;
      }
    }
    while (pos < trimmed.length && trimmed[pos] !== ',') {
      pos += 1;
    }
  }
  return false;
}
