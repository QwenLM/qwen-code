/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { foldManagedSearchCase } from './managed-sidebar-bridge';

export type ManagedHighlightRange = readonly [start: number, end: number];

export const EMPTY_MANAGED_HIGHLIGHT_RANGES: ReadonlyMap<
  string,
  ManagedHighlightRange
> = new Map();

export function validManagedHighlightRange(
  text: string,
  matchStart?: number,
  matchEnd?: number,
): ManagedHighlightRange | undefined {
  if (
    typeof matchStart === 'number' &&
    typeof matchEnd === 'number' &&
    Number.isInteger(matchStart) &&
    Number.isInteger(matchEnd) &&
    matchStart >= 0 &&
    matchEnd > matchStart &&
    matchEnd <= text.length
  ) {
    return [matchStart, matchEnd];
  }
  return undefined;
}

export function findFoldedManagedSnippetMatch(
  snippet: string,
  collapsedFoldedQuery: string,
): ManagedHighlightRange | undefined {
  if (!collapsedFoldedQuery) return undefined;
  const foldedSnippet = foldManagedSearchCase(snippet);
  let collapsed = '';
  const unitStart: number[] = [];
  const unitEnd: number[] = [];
  let inWhitespace = false;
  let offset = 0;

  for (const ch of foldedSnippet) {
    const nextOffset = offset + ch.length;
    if (/\s/.test(ch)) {
      if (!inWhitespace) {
        collapsed += ' ';
        unitStart.push(offset);
        unitEnd.push(nextOffset);
        inWhitespace = true;
      }
    } else {
      inWhitespace = false;
      for (let i = 0; i < ch.length; i += 1) {
        collapsed += ch[i];
        unitStart.push(offset);
        unitEnd.push(nextOffset);
      }
    }
    offset = nextOffset;
  }

  const index = collapsed.indexOf(collapsedFoldedQuery);
  if (index < 0) return undefined;
  const start = unitStart[index];
  const end = unitEnd[index + collapsedFoldedQuery.length - 1];
  return start !== undefined && end !== undefined && end > start
    ? [start, end]
    : undefined;
}

export function resolveManagedHighlightRange({
  text,
  matchStart,
  matchEnd,
  foldedQuery,
  pattern,
}: {
  text: string;
  matchStart?: number;
  matchEnd?: number;
  foldedQuery?: string;
  pattern?: RegExp;
}): ManagedHighlightRange | undefined {
  const valid = validManagedHighlightRange(text, matchStart, matchEnd);
  if (valid) return valid;
  if (foldedQuery) {
    return findFoldedManagedSnippetMatch(text, foldedQuery);
  }
  if (pattern) {
    const match = pattern.exec(text);
    if (match && match[0].length > 0) {
      return [match.index, match.index + match[0].length];
    }
  }
  return undefined;
}

export function ManagedHighlightText({
  text,
  range,
  matchStart,
  matchEnd,
  foldedQuery,
  pattern,
  prefixWindowChars,
}: {
  text: string;
  range?: ManagedHighlightRange;
  matchStart?: number;
  matchEnd?: number;
  foldedQuery?: string;
  pattern?: RegExp;
  prefixWindowChars?: number;
}) {
  const resolved =
    range !== undefined
      ? range
      : matchStart !== undefined ||
          matchEnd !== undefined ||
          foldedQuery ||
          pattern
        ? resolveManagedHighlightRange({
            text,
            matchStart,
            matchEnd,
            foldedQuery,
            pattern,
          })
        : undefined;
  if (!resolved) return text;
  const [start, end] = resolved;
  let prefix: string;
  if (prefixWindowChars !== undefined && prefixWindowChars > 0) {
    // Keep the highlighted range inside the visible single-line truncation even
    // when the server prefixes the snippet with its full lookbehind budget.
    let windowStart = Math.max(0, start - prefixWindowChars);
    // Never slice between a surrogate pair: a lone surrogate renders as U+FFFD.
    if (
      windowStart > 0 &&
      text.charCodeAt(windowStart) >= 0xdc00 &&
      text.charCodeAt(windowStart) <= 0xdfff &&
      text.charCodeAt(windowStart - 1) >= 0xd800 &&
      text.charCodeAt(windowStart - 1) <= 0xdbff
    ) {
      windowStart -= 1;
    }
    prefix =
      windowStart > 0
        ? `…${text.slice(windowStart, start)}`
        : text.slice(0, start);
  } else {
    prefix = text.slice(0, start);
  }
  return (
    <>
      {prefix}
      <mark className="bg-transparent font-semibold text-foreground">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}
