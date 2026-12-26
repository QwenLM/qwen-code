// @vitest-environment jsdom

import { expect, it } from 'vitest';
import katex from 'katex';
import {
  buildReplyQuoteSearchMatch,
  createReplyQuote,
} from '../utils/reply-quote';
import { extractSelectionQuoteContext } from '../utils/selectionClipboard';
import { findConversationSearchRange } from './conversation-search-range';

const LONG = Array.from({ length: 40 }, (_, index) => `segment${index}`).join(
  ' ',
);

function quoteRange(
  root: HTMLElement,
  quote: NonNullable<ReturnType<typeof createReplyQuote>>,
) {
  return findConversationSearchRange(root, buildReplyQuoteSearchMatch(quote)!);
}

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
    '<table><thead><tr><th><button data-selection-copy-include><span>Service</span></button></th><th><button data-selection-copy-include><span>Latency</span></button></th><th><button aria-label="Filter Latency">Filter</button></th></tr></thead><tbody><tr><td>Gateway</td><td>14ms</td><td>x</td></tr></tbody></table>';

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

it('locates cross-paragraph quotes via normalized fallback and disambiguates', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p>Intro block.</p><p>First line</p><p>Second line</p><p>Later block.</p><p>First line</p><p>Second line</p><p>Tail.</p>';
  // Keep paragraphs separate so the duplicate disambiguation uses the suffix.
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
  root.innerHTML = `<p>Lead <strong>${LONG}</strong> after.</p>`;
  const quote = createReplyQuote({
    messageId: 'assistant-rich',
    text: `**${LONG}**`,
    matchText: LONG,
    prefix: 'Lead ',
    suffix: ' after.',
  })!;
  const match = buildReplyQuoteSearchMatch(quote)!;
  expect(match.matchLength).toBe(LONG.length);
  expect(findConversationSearchRange(root, match)?.toString()).toBe(LONG);
});

it.each([
  ['plain', LONG, LONG],
  ['collapsed whitespace', LONG.replace(' ', '\n'), LONG.replace(' ', '\n')],
])(
  'scores the full selection suffix to distinguish duplicate long rich selections (%s)',
  (_label, rendered, expected) => {
    const root = document.createElement('div');
    root.innerHTML = `<p>Lead <strong>${rendered}</strong> first version.</p><p>Lead <strong>${rendered}</strong> second version.</p>`;
    const quote = createReplyQuote({
      messageId: 'assistant-second',
      text: `**${LONG}**`,
      matchText: LONG,
      prefix: 'Lead ',
      suffix: ' second version.',
    })!;
    const range = quoteRange(root, quote);
    expect(range?.toString()).toBe(expected);
    expect(range?.startContainer.parentElement).toBe(
      root.children[1]!.querySelector('strong'),
    );
  },
);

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
  const range = quoteRange(
    root,
    createReplyQuote({
      messageId: 'assistant-newline-context',
      text: '**alpha**\nbeta',
      matchText: 'alpha beta',
      prefix: 'After: ',
      suffix: ' in example B.',
    })!,
  );
  expect(range?.toString()).toBe('alpha\nbeta');
  expect(range?.startContainer.parentElement).toBe(strong);
});

it('compares duplicate context candidates across double spaces before choosing', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<p>Before: alpha beta in example A.</p><p>After: alpha  beta in example B.</p>';
  const range = quoteRange(
    root,
    createReplyQuote({
      messageId: 'assistant-double-space-context',
      text: '**alpha**  beta',
      matchText: 'alpha  beta',
      prefix: 'After: ',
      suffix: ' in example B.',
    })!,
  );
  expect(range?.toString()).toBe('alpha  beta');
  expect(range?.startContainer.parentElement).toBe(root.lastElementChild);
});

it('extends compact cross-block matches using the full selection length and suffix context', () => {
  const base = `xx${'y'.repeat(103)}`;
  const single = document.createElement('div');
  single.innerHTML = `<p>${base}</p>`;
  expect(
    findConversationSearchRange(single, {
      snippet: 'xx y',
      matchStart: 0,
      matchEnd: 4,
      matchLength: base.length,
    })?.toString(),
  ).toBe(base);

  const duplicate = document.createElement('div');
  duplicate.innerHTML = `<p>${base} suffix-one</p><p>${base} suffix-two</p>`;
  const range = findConversationSearchRange(duplicate, {
    snippet: 'xx y suffix-two',
    matchStart: 0,
    matchEnd: 4,
    matchLength: base.length,
  });
  expect(range?.toString()).toBe(base);
  expect(range?.startContainer.parentElement).toBe(duplicate.children[1]);
});

it('matches visible KaTeX glyph text and ignores hidden MathML duplicates', () => {
  const root = document.createElement('div');
  root.innerHTML = `<p>Before ${katex.renderToString('x^2 + 1')} After</p>`;
  const range = findConversationSearchRange(root, {
    snippet: 'x2+1',
    matchStart: 0,
    matchEnd: 4,
  });
  expect(range?.toString()).toBe('x2+1');
  expect(
    range?.startContainer.parentElement?.closest('.katex-html'),
  ).not.toBeNull();
});
