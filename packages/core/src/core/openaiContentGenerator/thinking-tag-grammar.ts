/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared `think`/`<thinking>` grammar. The converter's content-only classifier
 * and the leading-block demoter must agree on tag shape; a narrower whitespace
 * class here makes one side balance bytes the other treats as literal.
 */
export const THINKING_TAG_PATTERN = /<\/?think(?:ing)?\s*>/i;
export const THINKING_TAG_GLOBAL_PATTERN = /<\/?think(?:ing)?\s*>/gi;
export const OPENING_THINKING_TAG_PATTERN = /^<(?:think|thinking)\s*>/i;
export const LEADING_THINKING_TAG_PATTERN = /^\s*<\/?think(?:ing)?\s*>/i;

export function canBeStandaloneThinkingTagPrefix(text: string): boolean {
  const candidate = text.trimStart().toLowerCase();
  if (!candidate) return true;

  return ['<think', '<thinking', '</think', '</thinking'].some((tag) => {
    if (tag.startsWith(candidate)) return true;
    if (!candidate.startsWith(tag)) return false;
    return /^\s*(?:>\s*)?$/.test(candidate.slice(tag.length));
  });
}

/** True when `text` can still grow into an opening tag at its start. */
export function canBeOpeningThinkingTagPrefix(text: string): boolean {
  const candidate = text.trimStart();
  if (!candidate || candidate.startsWith('</')) return false;
  return canBeStandaloneThinkingTagPrefix(candidate);
}
