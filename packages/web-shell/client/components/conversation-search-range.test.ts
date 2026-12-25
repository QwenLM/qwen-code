// @vitest-environment jsdom

import { expect, it } from 'vitest';
import {
  buildReplyQuoteSearchMatch,
  createReplyQuote,
} from '../utils/reply-quote';
import { extractSelectionQuoteContext } from '../utils/selectionClipboard';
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

it('locates cross-paragraph quoted selections via whitespace-normalized fallback and disambiguates duplicates', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p>Intro block.</p><p>First line</p><p>Second line</p><p>Later block.</p><p>First line</p><p>Second line</p><p>Tail.</p>';
  const prefix = 'Later block.';
  const quote = 'First line\n\nSecond line';
  const suffix = 'Tail.';
  const range = findConversationSearchRange(root, {
    snippet: `${prefix}${quote}${suffix}`,
    matchStart: prefix.length,
    matchEnd: prefix.length + quote.length,
  });
  expect(range?.toString()).toBe('First lineSecond line');
  expect(range?.startContainer.parentElement).toBe(root.children[4]);
  expect(range?.endContainer.parentElement).toBe(root.children[5]);
});

it('matches a collapsed-whitespace snippet against a rendered preformatted newline', () => {
  const root = document.createElement('div');
  root.innerHTML = '<pre>a\nb</pre>';
  const range = findConversationSearchRange(root, {
    snippet: 'a b',
    matchStart: 0,
    matchEnd: 3,
  });
  expect(range?.toString()).toBe('a\nb');
});

it('extracts renderedText, prefix, and suffix around a DOM Range spanning inline elements', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p>Before target: use <code>exponential backoff</code> with jitter after retry.</p>';
  const p = root.firstElementChild!;
  const codeText = p.querySelector('code')!.firstChild!;
  const trailingText = p.lastChild!;
  const range = document.createRange();
  range.setStart(codeText, 0);
  range.setEnd(trailingText, ' with jitter'.length);

  const ctx = extractSelectionQuoteContext(root, range);
  expect(ctx).toEqual({
    renderedText: 'exponential backoff with jitter',
    prefix: 'Before target: use ',
    suffix: ' after retry.',
  });

  const located = findConversationSearchRange(root, {
    snippet: `${ctx!.prefix ?? ''}${ctx!.renderedText}${ctx!.suffix ?? ''}`,
    matchStart: (ctx!.prefix ?? '').length,
    matchEnd: (ctx!.prefix ?? '').length + ctx!.renderedText.length,
  });
  expect(located?.toString()).toBe('exponential backoff with jitter');
});

it('extends a truncated rich-text hint to the full rendered selection length', () => {
  const root = document.createElement('div');
  const rendered = Array.from(
    { length: 40 },
    (_, index) => `segment${index}`,
  ).join(' ');
  root.innerHTML = `<p>Lead <strong>${rendered}</strong> after.</p>`;
  const quote = createReplyQuote({
    messageId: 'assistant-rich',
    text: `**${rendered}**`,
    matchText: rendered,
    prefix: 'Lead ',
    suffix: ' after.',
  })!;
  const match = buildReplyQuoteSearchMatch(quote)!;
  expect(match.matchLength).toBe(rendered.length);
  const range = findConversationSearchRange(root, match);
  expect(range?.toString()).toBe(rendered);
});

it('scores the full selection suffix to distinguish duplicate long rich selections', () => {
  const root = document.createElement('div');
  const rendered = Array.from(
    { length: 40 },
    (_, index) => `segment${index}`,
  ).join(' ');
  root.innerHTML = `<p>Lead <strong>${rendered}</strong> first version.</p><p>Lead <strong>${rendered}</strong> second version.</p>`;
  const quote = createReplyQuote({
    messageId: 'assistant-second',
    text: `**${rendered}**`,
    matchText: rendered,
    prefix: 'Lead ',
    suffix: ' second version.',
  })!;
  const range = findConversationSearchRange(
    root,
    buildReplyQuoteSearchMatch(quote)!,
  );
  expect(range?.toString()).toBe(rendered);
  expect(range?.startContainer.parentElement).toBe(
    root.children[1]!.querySelector('strong'),
  );
});

it('compares duplicate context candidates across newline whitespace before choosing', () => {
  const root = document.createElement('div');
  const first = document.createElement('p');
  first.textContent = 'Before: alpha beta in example A.';
  const second = document.createElement('p');
  second.append('After: ');
  const strong = document.createElement('strong');
  strong.textContent = 'alpha';
  second.append(strong, '\nbeta in example B.');
  root.append(first, second);
  const quote = createReplyQuote({
    messageId: 'assistant-newline-context',
    text: '**alpha**\nbeta',
    matchText: 'alpha beta',
    prefix: 'After: ',
    suffix: ' in example B.',
  })!;
  const range = findConversationSearchRange(
    root,
    buildReplyQuoteSearchMatch(quote)!,
  );
  expect(range?.toString()).toBe('alpha\nbeta');
  expect(range?.startContainer.parentElement).toBe(strong);
});

it('compares duplicate context candidates across double spaces before choosing', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p>Before: alpha beta in example A.</p><p>After: alpha  beta in example B.</p>';
  const quote = createReplyQuote({
    messageId: 'assistant-double-space-context',
    text: '**alpha**  beta',
    matchText: 'alpha  beta',
    prefix: 'After: ',
    suffix: ' in example B.',
  })!;
  const range = findConversationSearchRange(
    root,
    buildReplyQuoteSearchMatch(quote)!,
  );
  expect(range?.toString()).toBe('alpha  beta');
  expect(range?.startContainer.parentElement).toBe(root.lastElementChild);
});

it('uses the full selection length when resolving compact cross-block matches', () => {
  const root = document.createElement('div');
  const text = `xx${'y'.repeat(103)}`;
  root.innerHTML = `<p>${text}</p>`;
  const range = findConversationSearchRange(root, {
    snippet: 'xx y',
    matchStart: 0,
    matchEnd: 4,
    matchLength: text.length,
  });
  expect(range?.toString()).toBe(text);
});

it('scores compact duplicate matches with the context after the full selection', () => {
  const root = document.createElement('div');
  const base = `xx${'y'.repeat(103)}`;
  root.innerHTML = `<p>${base} suffix-one</p><p>${base} suffix-two</p>`;
  const range = findConversationSearchRange(root, {
    snippet: 'xx y suffix-two',
    matchStart: 0,
    matchEnd: 4,
    matchLength: base.length,
  });
  expect(range?.toString()).toBe(base);
  expect(range?.startContainer.parentElement).toBe(root.children[1]);
});

it('keeps suffix scoring aligned across collapsed whitespace for long selections', () => {
  const root = document.createElement('div');
  const rendered = Array.from(
    { length: 40 },
    (_, index) => `segment${index}`,
  ).join(' ');
  const multiline = rendered.replace(' ', '\n');
  root.innerHTML = `<p>Lead <strong>${multiline}</strong> first version.</p><p>Lead <strong>${multiline}</strong> second version.</p>`;
  const quote = createReplyQuote({
    messageId: 'assistant-multiline-second',
    text: `**${rendered}**`,
    matchText: rendered,
    prefix: 'Lead ',
    suffix: ' second version.',
  })!;
  const range = findConversationSearchRange(
    root,
    buildReplyQuoteSearchMatch(quote)!,
  );
  expect(range?.toString()).toBe(multiline);
  expect(range?.startContainer.parentElement).toBe(
    root.children[1]!.querySelector('strong'),
  );
});
