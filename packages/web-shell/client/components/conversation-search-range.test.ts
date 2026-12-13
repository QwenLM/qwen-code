// @vitest-environment jsdom

import { expect, it } from 'vitest';
import { findConversationSearchRange } from './conversation-search-range';

it('locates rendered text across inline nodes and skips hidden copies', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p hidden>the answer is here</p><p>Now the <code>answer</code> is here.</p>';
  const range = findConversationSearchRange(root, {
    snippet: 'the answer is here',
    matchStart: 0,
    matchEnd: 18,
  });
  expect(range?.toString()).toBe('the answer is here');
  expect(range?.startContainer.parentElement).toBe(root.lastElementChild);
  expect(range?.startOffset).toBe(4);
});

it('uses the snippet context to distinguish the original match from a rendered duplicate', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p><b>shared</b> phrase.</p><p>The shared phrase below.</p>';
  const range = findConversationSearchRange(root, {
    snippet: 'The shared phrase below.',
    matchStart: 4,
    matchEnd: 17,
  });
  expect(range?.toString()).toBe('shared phrase');
  expect(range?.startContainer.parentElement).toBe(root.lastElementChild);
});

it('returns no range when the raw Markdown syntax is absent from the rendering', () => {
  const root = document.createElement('div');
  root.innerHTML = '<p>The <code>answer</code>.</p>';
  expect(
    findConversationSearchRange(root, {
      snippet: '`answer`',
      matchStart: 0,
      matchEnd: 8,
    }),
  ).toBeUndefined();
});
