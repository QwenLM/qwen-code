/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const SELECT_PREFIX = 'select:';

/**
 * Strip a single layer of surrounding `"` or `'` quotes if present so names
 * pasted back as JSON-quoted string literals resolve cleanly. Mismatched or
 * unbalanced quotes are returned unchanged.
 */
export function stripMatchingQuotes(s: string): string {
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Extract the trimmed body of a case-insensitive `select:<...>` query, or
 * `null` when the query is not a `select:` selector.
 */
export function extractSelectBody(query: string): string | null {
  if (!query.toLowerCase().startsWith(SELECT_PREFIX)) return null;
  return query.slice(SELECT_PREFIX.length).trim();
}
