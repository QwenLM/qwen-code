/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { escapeXml } from '../constants/xmlTags.js';

/** Directory scopes become callable names and are repeated in model metadata. */
export function isSafeDirectorySkillScope(scope: string): boolean {
  // The permission checker trims the requested name before looking it up.
  return scope === scope.trim() && !/[<>\p{Cc}\p{Cf}\u2028\u2029]/u.test(scope);
}

function foldSkillMetadataLines(text: string): string {
  const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
  if (lines.length === 1) return text;

  // Classify continuation lines before trimming so code indentation is visible.
  let openFence: string | undefined;
  const parts: string[] = [];
  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    let part = line;
    if (openFence) {
      if (fence?.[1].startsWith(openFence) && !fence[2].trim()) {
        openFence = undefined;
      }
    } else if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      openFence = fence[1];
    } else if (parts.length > 0) {
      part = line.replace(/^ {0,3}[-+*][ \t]+(?=\S)/, '');
    }
    part = part.trim();
    if (part) parts.push(part);
  }
  return parts.join(' ');
}

/** Format display metadata without changing identity keys or escaping existing entities. */
export function normalizeSkillMetadataText(text: string): string {
  return foldSkillMetadataLines(text)
    .replace(
      /<\/?system-reminder(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi,
      escapeXml,
    )
    .replace(/<(?=\/?system-reminder(?:[\s/>]|$))/gi, '&lt;');
}
