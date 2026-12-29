/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { unescapePath } from './paths.js';

const NON_URL_CHAR = /[^A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;

export interface AtCommandPart {
  type: 'text' | 'atPath';
  content: string;
}

/**
 * Splits a query into text and `@path` parts. Shared by the CLI `@` command
 * processor and diff-remember's `@path` mention scanner.
 */
export function parseAtCommands(
  query: string,
  splitAdjacentSessionReferences = false,
  sessionMentionPrefix = 'session:',
): AtCommandPart[] {
  const parts: AtCommandPart[] = [];
  let currentIndex = 0;

  while (currentIndex < query.length) {
    let atIndex = -1;
    let nextSearchIndex = currentIndex;
    while (nextSearchIndex < query.length) {
      if (
        query[nextSearchIndex] === '@' &&
        (nextSearchIndex === 0 || query[nextSearchIndex - 1] !== '\\')
      ) {
        atIndex = nextSearchIndex;
        break;
      }
      nextSearchIndex += 1;
    }

    if (atIndex === -1) {
      if (currentIndex < query.length) {
        parts.push({ type: 'text', content: query.substring(currentIndex) });
      }
      break;
    }

    if (atIndex > currentIndex) {
      parts.push({
        type: 'text',
        content: query.substring(currentIndex, atIndex),
      });
    }

    // URL refs are delimited by RFC 3986 characters, not prose punctuation:
    // `?`/`&`/`,`/`;` are structural in presigned URLs, and prose written
    // without spaces after a URL (for example CJK punctuation) must not be
    // swallowed into the URL.
    const isUrlRef = /^https?:\/\//i.test(query.slice(atIndex + 1));
    const isSessionRef =
      splitAdjacentSessionReferences &&
      query.startsWith(sessionMentionPrefix, atIndex + 1);
    let pathEndIndex = atIndex + 1;
    let inEscape = false;
    while (pathEndIndex < query.length) {
      const char = query[pathEndIndex]!;
      if (inEscape) {
        inEscape = false;
        if (
          isSessionRef &&
          /\s/.test(char) &&
          query[pathEndIndex + 1] === '@'
        ) {
          pathEndIndex += 1;
        }
      } else if (char === '\\') {
        inEscape = true;
      } else if (isUrlRef) {
        if (NON_URL_CHAR.test(char)) break;
      } else if (
        isSessionRef &&
        char === '@' &&
        query.startsWith(sessionMentionPrefix, pathEndIndex + 1)
      ) {
        break;
      } else if (/[,\s;!?()[\]{}]/.test(char)) {
        // Path ends at the first unescaped whitespace or punctuation.
        break;
      } else if (char === '.') {
        // A dot ends the path only at a sentence boundary, not before an
        // extension such as `.txt` or `.json`.
        const nextChar =
          pathEndIndex + 1 < query.length ? query[pathEndIndex + 1] : '';
        if (nextChar === '' || /\s/.test(nextChar)) {
          break;
        }
      }
      pathEndIndex += 1;
    }

    let rawAtPath = query.substring(atIndex, pathEndIndex);
    if (isUrlRef) {
      const trimmed = rawAtPath.replace(/[.,;:!?]+$/, '');
      pathEndIndex = atIndex + trimmed.length;
      rawAtPath = trimmed;
    }
    const atPath = unescapePath(rawAtPath);
    parts.push({ type: 'atPath', content: atPath });
    currentIndex = pathEndIndex;
  }

  return parts.filter(
    (part) => !(part.type === 'text' && part.content.trim() === ''),
  );
}

/**
 * Extracts `@path` file mentions from a user prompt for diff-remember:
 * skips URLs, lone `@`, and `ext:`/`session:`/`mcp:` references.
 */
export function parseAtMentions(prompt: string): string[] {
  if (typeof prompt !== 'string' || prompt.length === 0) return [];
  const mentions: string[] = [];
  const seen = new Set<string>();
  for (const part of parseAtCommands(prompt)) {
    if (part.type !== 'atPath' || part.content === '@') continue;
    const pathName = part.content.slice(1);
    if (!pathName) continue;
    if (/^https?:\/\//i.test(pathName)) continue;
    if (/^(ext:|session:|mcp:)/i.test(pathName)) continue;
    if (!seen.has(pathName)) {
      seen.add(pathName);
      mentions.push(pathName);
    }
  }
  return mentions;
}
