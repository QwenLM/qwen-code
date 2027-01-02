/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';

/** Converts an MCP tool result's content array into model response parts. */
export function clientFilesResultParts(result: {
  content?: unknown[];
}): Part[] {
  const parts: Part[] = [];
  for (const item of result.content ?? []) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as {
      type?: string;
      text?: string;
      data?: string;
      mimeType?: string;
    };
    if (entry.type === 'text' && typeof entry.text === 'string') {
      parts.push({ text: entry.text });
    } else if (
      entry.type === 'image' &&
      typeof entry.data === 'string' &&
      typeof entry.mimeType === 'string'
    ) {
      parts.push({
        inlineData: { mimeType: entry.mimeType, data: entry.data },
      });
    } else {
      parts.push({ text: JSON.stringify(item) });
    }
  }
  if (parts.length === 0) parts.push({ text: '' });
  return parts;
}
