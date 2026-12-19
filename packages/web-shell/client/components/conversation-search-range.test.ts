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

it('locates a match inside a copyable table header button but still skips other buttons', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<table><thead><tr>' +
    '<th><button data-selection-copy-include><span>Service</span></button></th>' +
    '<th><button data-selection-copy-include><span>Latency</span></button></th>' +
    '<th><button aria-label="Filter Latency">Filter</button></th>' +
    '</tr></thead><tbody><tr><td>Gateway</td><td>14ms</td><td>x</td></tr></tbody></table>';

  // The header row is the first occurrence, so the walker must not drop it.
  const range = findConversationSearchRange(root, {
    snippet: 'Service Latency Filter',
    matchStart: 8,
    matchEnd: 15,
  });
  expect(range?.toString()).toBe('Latency');
  expect(range?.startContainer.parentElement?.tagName).toBe('SPAN');
  expect(
    range?.startContainer.parentElement?.closest(
      'button[data-selection-copy-include]',
    ),
  ).not.toBeNull();

  // A plain control button stays excluded from the searchable text.
  expect(
    findConversationSearchRange(root, {
      snippet: 'Filter',
      matchStart: 0,
      matchEnd: 6,
    }),
  ).toBeUndefined();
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
