/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ConversationSearchMatch {
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

export function createConversationSearchSnippet(
  text: string,
  query: string,
): ConversationSearchMatch | undefined {
  if (!query) return undefined;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(escaped, 'iu').exec(text);
  if (!match) return undefined;
  const start = Math.max(0, match.index - 60);
  const prefix = start > 0 ? '…' : '';
  const end = Math.min(text.length, match.index + match[0].length + 140);
  return {
    snippet: prefix + text.slice(start, end) + (end < text.length ? '…' : ''),
    matchStart: prefix.length + match.index - start,
    matchEnd: prefix.length + match.index - start + match[0].length,
  };
}
