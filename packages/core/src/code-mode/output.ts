/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

export const EXEC_MAX_OUTPUT_CHARS = 32_000;

// A cut is made in UTF-16 units and can land inside a surrogate pair: each
// backs off one unit then, so no half of a character sits at a seam.
function cutHead(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

function cutTail(text: string, start: number): string {
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

export function boundCodeModeOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n… code mode output truncated …\n';
  if (maxChars <= marker.length) return cutHead(text, maxChars);
  const head = Math.ceil((maxChars - marker.length) / 2);
  const tail = maxChars - marker.length - head;
  return (
    cutHead(text, head) +
    marker +
    (tail > 0 ? cutTail(text, text.length - tail) : '')
  );
}
