/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { wrapSystemReminder } from './environmentContext.js';

const LIVE_CONTEXT = 'qwen-code:live-conversation';

export function isLiveContext(part: Part): boolean {
  return part.partMetadata?.[LIVE_CONTEXT] === true;
}

export function getLiveContextSnapshot(
  history: readonly Content[],
  prompt: string | undefined,
): Part | undefined {
  if (!prompt) return undefined;
  const text = wrapSystemReminder(prompt);
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== 'user') continue;
    const previous = history[i].parts?.findLast(isLiveContext);
    if (!previous) continue;
    if (previous.text === text) return undefined;
    break;
  }
  return { text, partMetadata: { [LIVE_CONTEXT]: true } };
}

// A child may inherit the conversation, but it isn't the voice backend.
export function withoutLiveContext(history: Content[]): Content[] {
  if (!history.some((entry) => entry.parts?.some(isLiveContext)))
    return history;
  return history.flatMap((entry) => {
    if (!entry.parts?.some(isLiveContext)) return [entry];
    const parts = entry.parts.filter((part) => !isLiveContext(part));
    return parts.length ? [{ ...entry, parts }] : [];
  });
}
