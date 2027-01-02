/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { createConversationSearchSnippet } from './conversation-search-snippet';

it('keeps surrogate pairs intact at both edges and preserves the highlight', () => {
  const text = '😀' + 'a'.repeat(59) + 'hit' + 'b'.repeat(139) + '😀';
  const match = createConversationSearchSnippet(text, 'hit')!;
  expect(match.snippet).toBe(text);
  expect(match.snippet.slice(match.matchStart, match.matchEnd)).toBe('hit');

  const clipped = createConversationSearchSnippet('x' + text + 'y', 'hit')!;
  expect(clipped.snippet).toBe('…' + text + '…');
  expect(clipped.snippet.slice(clipped.matchStart, clipped.matchEnd)).toBe(
    'hit',
  );
});
