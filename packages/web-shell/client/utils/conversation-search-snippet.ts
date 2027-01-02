/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ConversationSearchMatch {
  snippet: string;
  matchStart: number;
  matchEnd: number;
  /** Full visible-text length when the match hint is shorter than the selection. */
  matchLength?: number;
}

export function escapeConversationSearchQuery(query: string): string {
  return query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileConversationSearchPattern(
  query: string,
): RegExp | undefined {
  if (!query) return undefined;
  return new RegExp(escapeConversationSearchQuery(query), 'iu');
}

export function findConversationSearchMatch(
  text: string,
  pattern: RegExp,
): ConversationSearchMatch | undefined {
  const match = pattern.exec(text);
  if (!match) return undefined;
  let start = Math.max(0, match.index - 60);
  let end = Math.min(text.length, match.index + match[0].length + 140);
  // Extend a cut through a surrogate pair to include the whole code point.
  if ((text.codePointAt(start - 1) ?? 0) > 0xffff) start--;
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end++;
  const prefix = start > 0 ? '…' : '';
  return {
    snippet: prefix + text.slice(start, end) + (end < text.length ? '…' : ''),
    matchStart: prefix.length + match.index - start,
    matchEnd: prefix.length + match.index - start + match[0].length,
  };
}

export function createConversationSearchSnippet(
  text: string,
  query: string,
): ConversationSearchMatch | undefined {
  const pattern = compileConversationSearchPattern(query);
  if (!pattern) return undefined;
  return findConversationSearchMatch(text, pattern);
}
