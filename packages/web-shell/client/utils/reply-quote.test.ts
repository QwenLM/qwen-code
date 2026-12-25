/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildReplyQuoteSearchMatch,
  canAdoptReplyQuotes,
  createReplyQuote,
  encodeReplyQuoteHref,
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  formatMessageWithReplyQuotesForPlainCopy,
  formatReplyQuoteBlock,
  formatReplyQuotePreview,
  isSameReplyQuote,
  MAX_QUOTED_PROMPT_LENGTH,
  MAX_REPLY_QUOTE_CONTEXT_LENGTH,
  MAX_REPLY_QUOTE_HREF_LENGTH,
  MAX_REPLY_QUOTE_ID_LENGTH,
  MAX_REPLY_QUOTE_MATCH_HINT_LENGTH,
  MAX_REPLY_QUOTE_MATCH_LENGTH,
  MAX_REPLY_QUOTE_TEXT_LENGTH,
  MAX_REPLY_QUOTES_PER_MESSAGE,
  parseReplyQuoteHref,
  parseReplyQuotesFromMessage,
  stripReplyQuotesForPreview,
} from './reply-quote';

describe('reply-quote codec and expansion', () => {
  it('round-trips single and multi-paragraph quotes with blank lines and nested blockquotes', () => {
    const quote = createReplyQuote({
      messageId: 'assistant/msg (1)?a=b&c=d#hash',
      text: 'First paragraph.\n\n> Nested quote\n```ts\nconst x = 1;\n```',
      matchText: 'First paragraph. Nested quote const x = 1;',
      prefix: 'before (ctx) ',
      suffix: ' after (ctx)',
      recordId: 'rec:42/part(1)',
    });
    expect(quote).not.toBeNull();

    const expanded = expandPromptWithReplyQuotes(
      [quote!],
      'How does this retry?',
    );
    const parsed = parseReplyQuotesFromMessage(expanded);

    expect(parsed.quotes).toEqual([quote]);
    expect(parsed.body).toBe('How does this retry?');
    expect(expanded.slice(parsed.bodyStartOffset)).toBe(parsed.body);
  });

  it('omits matchText when it matches the quote body modulo whitespace', () => {
    const quote = createReplyQuote({
      messageId: 'msg-1',
      text: 'Hello   world\nline two',
      matchText: 'Hello world line two',
    });
    expect(quote).toEqual({
      messageId: 'msg-1',
      text: 'Hello   world\nline two',
    });
    expect(encodeReplyQuoteHref(quote!)).toBe('qwen-quote://v1/msg-1');
  });

  it('round-trips multiple quotes and quote-only messages without trailing body', () => {
    const q1 = createReplyQuote({ messageId: 'm-1', text: 'First snippet' })!;
    const q2 = createReplyQuote({ messageId: 'm-2', text: 'Second snippet' })!;

    const withBody = expandPromptWithReplyQuotes(
      [q1, q2],
      'Compare these two.',
    );
    const parsedWithBody = parseReplyQuotesFromMessage(withBody);
    expect(parsedWithBody.quotes).toEqual([q1, q2]);
    expect(parsedWithBody.body).toBe('Compare these two.');
    expect(withBody.slice(parsedWithBody.bodyStartOffset)).toBe(
      'Compare these two.',
    );

    const quoteOnly = expandPromptWithReplyQuotes([q1], '');
    const parsedOnly = parseReplyQuotesFromMessage(quoteOnly);
    expect(parsedOnly.quotes).toEqual([q1]);
    expect(parsedOnly.body).toBe('');
    expect(parsedOnly.bodyStartOffset).toBe(quoteOnly.length);
  });

  it('preserves exact bodyStartOffset for CRLF line endings', () => {
    const raw =
      '> [Quoted reply](qwen-quote://v1/msg-crlf)\r\n> Line one\r\n> Line two\r\n\r\nFollow up with @src/app.ts';
    const parsed = parseReplyQuotesFromMessage(raw);
    expect(parsed.quotes).toEqual([
      { messageId: 'msg-crlf', text: 'Line one\nLine two' },
    ]);
    expect(parsed.body).toBe('Follow up with @src/app.ts');
    expect(raw.slice(parsed.bodyStartOffset)).toBe(parsed.body);
  });

  it('truncates oversized quote bodies and context edges without splitting surrogate pairs', () => {
    const oversized = `${'a'.repeat(MAX_REPLY_QUOTE_TEXT_LENGTH - 2)}🚀tail`;
    const quote = createReplyQuote({
      messageId: 'msg-emoji',
      text: oversized,
      prefix: `lead🚀${'p'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH - 1)}`,
      suffix: `${'s'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH - 1)}🚀tail`,
      matchText: `${'m'.repeat(MAX_REPLY_QUOTE_MATCH_HINT_LENGTH - 1)}🚀tail`,
    });

    expect(quote).not.toBeNull();
    expect(quote!.text.length).toBeLessThanOrEqual(MAX_REPLY_QUOTE_TEXT_LENGTH);
    expect(quote!.text.endsWith('…')).toBe(true);
    expect(/[\uD800-\uDBFF]…$/.test(quote!.text)).toBe(false);
    expect(quote!.prefix!.length).toBeLessThanOrEqual(
      MAX_REPLY_QUOTE_CONTEXT_LENGTH,
    );
    expect(/^[\uDC00-\uDFFF]/.test(quote!.prefix!)).toBe(false);
    expect(quote!.suffix!.length).toBeLessThanOrEqual(
      MAX_REPLY_QUOTE_CONTEXT_LENGTH,
    );
    expect(/[\uD800-\uDBFF]$/.test(quote!.suffix!)).toBe(false);
    expect(quote!.matchText!.length).toBeLessThanOrEqual(
      MAX_REPLY_QUOTE_MATCH_HINT_LENGTH,
    );
    expect(quote!.matchText!.endsWith('…')).toBe(false);
  });

  it('round-trips the full rendered selection length alongside a truncated DOM hint', () => {
    const rendered = Array.from(
      { length: 40 },
      (_, index) => `word${index}`,
    ).join(' ');
    const quote = createReplyQuote({
      messageId: 'assistant-rich',
      text: `**${rendered}**`,
      matchText: rendered,
      prefix: 'Before ',
      suffix: ' after',
      recordId: 'rec-rich',
    })!;
    expect(quote.matchText).toHaveLength(MAX_REPLY_QUOTE_MATCH_HINT_LENGTH);
    expect(quote.matchLength).toBe(rendered.length);

    const parsed = parseReplyQuotesFromMessage(
      expandPromptWithReplyQuotes([quote], 'Ask about this'),
    );
    expect(parsed.quotes).toEqual([quote]);
    const match = buildReplyQuoteSearchMatch(parsed.quotes[0]!)!;
    expect(match.matchLength).toBe(rendered.length);
    expect(match.matchEnd - match.matchStart).toBe(
      MAX_REPLY_QUOTE_MATCH_HINT_LENGTH,
    );

    const multiline = createReplyQuote({
      messageId: 'assistant-multiline',
      text: '**alpha**\n\n**beta**',
      matchText: 'alpha\n\nbeta',
    })!;
    expect(multiline.matchLength).toBe('alpha\n\nbeta'.length);
  });

  it('checks quote capacity using deduplicated quote identity', () => {
    const existing = Array.from(
      { length: MAX_REPLY_QUOTES_PER_MESSAGE },
      (_, index) =>
        createReplyQuote({ messageId: `m-${index}`, text: `Quote ${index}` })!,
    );
    expect(canAdoptReplyQuotes(existing, [existing[0]!])).toBe(true);
    expect(
      canAdoptReplyQuotes(existing, [
        createReplyQuote({ messageId: 'm-new', text: 'New quote' })!,
      ]),
    ).toBe(false);
    expect(
      canAdoptReplyQuotes(existing.slice(0, -1), [
        existing[0]!,
        createReplyQuote({
          messageId: 'm-new',
          text: 'New quote',
        })!,
      ]),
    ).toBe(true);
  });

  it('drops optional query parameters when encoded href would exceed the max length', () => {
    const longId = '中'.repeat(200);
    const quote = createReplyQuote({
      messageId: longId,
      text: 'Quoted text',
      matchText: '汉'.repeat(MAX_REPLY_QUOTE_MATCH_HINT_LENGTH),
      prefix: '前'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH),
      suffix: '后'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH),
      recordId: '录'.repeat(100),
    })!;
    const href = encodeReplyQuoteHref(quote);
    expect(href.length).toBeLessThanOrEqual(MAX_REPLY_QUOTE_HREF_LENGTH);
    expect(parseReplyQuoteHref(href)?.messageId).toBe(longId);
  });

  it('rejects malformed, disallowed-protocol, and suspicious quote hrefs', () => {
    const invalidHrefs = [
      '',
      'javascript:alert(1)',
      'https://example.com/v1/msg-1',
      'qwen-quote://v2/msg-1',
      'qwen-quote://v1/',
      'qwen-quote://v1/msg-1/extra',
      'qwen-quote://v1/user@host',
      'qwen-quote://v1/msg-1#frag',
      'qwen-quote://v1/msg-1?',
      'qwen-quote://v1/msg-1?p=a?b=c',
      'qwen-quote://v1/msg-1?unknown=1',
      'qwen-quote://v1/msg-1?p=a&p=b',
      'qwen-quote://v1/msg-1?p=',
      'qwen-quote://v1/msg-1?=val',
      'qwen-quote://v1/msg-1?p=a=b',
      'qwen-quote://v1/%ZZ',
      'qwen-quote://v1/msg%00id',
      'qwen-quote://v1/msg%0Aid',
      'qwen-quote://v1/msg(1)',
      `qwen-quote://v1/${'a'.repeat(MAX_REPLY_QUOTE_ID_LENGTH + 1)}`,
      `qwen-quote://v1/msg-1?p=${'a'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH + 1)}`,
      `qwen-quote://v1/msg-1?s=${'a'.repeat(MAX_REPLY_QUOTE_CONTEXT_LENGTH + 1)}`,
      `qwen-quote://v1/msg-1?m=${'a'.repeat(MAX_REPLY_QUOTE_MATCH_HINT_LENGTH + 1)}`,
      'qwen-quote://v1/msg-1?m=abc&l=0',
      'qwen-quote://v1/msg-1?m=abc&l=abc',
      'qwen-quote://v1/msg-1?m=abc&l=2',
      `qwen-quote://v1/msg-1?m=abc&l=${MAX_REPLY_QUOTE_MATCH_LENGTH + 1}`,
      'qwen-quote://v1/msg-1?l=12',
      `qwen-quote://v1/msg-1?r=${'a'.repeat(MAX_REPLY_QUOTE_ID_LENGTH + 1)}`,
      `qwen-quote://v1/msg-1?m=${'a'.repeat(MAX_REPLY_QUOTE_HREF_LENGTH)}`,
    ];

    for (const href of invalidHrefs) {
      expect({ href, parsed: parseReplyQuoteHref(href) }).toEqual({
        href,
        parsed: null,
      });
    }
  });

  it('does not misparse invalid links, non-leading blocks, ordinary blockquotes, or broken separators', () => {
    const verbatimCases = [
      '> Ordinary user blockquote\n\nFollow up',
      '> [Quoted reply](javascript:alert(1))\n> body\n\nFollow up',
      '> [Quoted reply](https://example.com/v1/msg-1)\n> body\n\nFollow up',
      '> [Quoted reply](qwen-quote://v2/msg-1)\n> body\n\nFollow up',
      '> [Quoted reply](qwen-quote://v1/msg-1)\n\nMissing body',
      '> [Quoted reply](qwen-quote://v1/msg-1)\n>   \n\nBlank body',
      '> [Quoted reply](qwen-quote://v1/msg-1)\n> line\nNo blank line before body',
      '> [Quoted reply](qwen-quote://v1/msg-1) extra trailing text\n> line\n\nFollow up',
      '> [Quoted reply](qwen-quote://v1/msg-1)\n>nospace\n\nFollow up',
      'User text first\n\n> [Quoted reply](qwen-quote://v1/msg-1)\n> body',
      '```markdown\n> [Quoted reply](qwen-quote://v1/msg-1)\n> body\n```',
    ];

    for (const content of verbatimCases) {
      const parsed = parseReplyQuotesFromMessage(content);
      expect(parsed).toEqual({
        quotes: [],
        body: content,
        bodyStartOffset: 0,
      });
    }
  });

  it('caps parsed leading quote blocks at MAX_REPLY_QUOTES_PER_MESSAGE and preserves the remainder verbatim', () => {
    const blocks = Array.from(
      { length: MAX_REPLY_QUOTES_PER_MESSAGE + 2 },
      (_, i) =>
        formatReplyQuoteBlock({ messageId: `m-${i}`, text: `Quote ${i}` }),
    );
    const content = `${blocks.join('\n\n')}\n\nFinal question`;
    const parsed = parseReplyQuotesFromMessage(content);

    expect(parsed.quotes).toHaveLength(MAX_REPLY_QUOTES_PER_MESSAGE);
    expect(parsed.body).toContain(`Quote ${MAX_REPLY_QUOTES_PER_MESSAGE}`);
    expect(parsed.body).toContain('Final question');
    expect(content.slice(parsed.bodyStartOffset)).toBe(parsed.body);
  });

  it('formats plain-text copy, previews, title stripping, deduplication, and expanded length checks', () => {
    const q1 = createReplyQuote({
      messageId: 'm-1',
      text: 'Line 1\n\nLine 2',
    })!;
    const q1Dup = createReplyQuote({
      messageId: 'm-1',
      text: 'Line 1\n\nLine 2',
    })!;
    const q2 = createReplyQuote({ messageId: 'm-2', text: 'Different' })!;
    expect(isSameReplyQuote(q1, q1Dup)).toBe(true);
    expect(isSameReplyQuote(q1, q2)).toBe(false);

    const rich = createReplyQuote({
      messageId: 'm-rich',
      text: '**bold**',
      matchText: 'bold',
    })!;
    const legacyRich = { ...rich, matchLength: undefined };
    expect(isSameReplyQuote(rich, legacyRich)).toBe(true);
    expect(isSameReplyQuote(legacyRich, rich)).toBe(true);
    expect(
      isSameReplyQuote(rich, {
        ...rich,
        matchLength: (rich.matchLength ?? 0) + 1,
      }),
    ).toBe(false);

    const expanded = expandPromptWithReplyQuotes([q1], 'Please clarify.');
    expect(formatMessageWithReplyQuotesForPlainCopy(expanded)).toBe(
      '> Line 1\n>\n> Line 2\n\nPlease clarify.',
    );
    expect(formatReplyQuotePreview('  hello \n\t world  ', 8)).toBe('hello w…');
    expect(stripReplyQuotesForPreview(expanded)).toBe('Please clarify.');
    expect(
      stripReplyQuotesForPreview(expandPromptWithReplyQuotes([q1], '')),
    ).toBe('Line 1 Line 2');

    expect(
      exceedsExpandedPromptLength(expanded, MAX_QUOTED_PROMPT_LENGTH),
    ).toBe(false);
    expect(exceedsExpandedPromptLength(expanded, expanded.length - 1)).toBe(
      true,
    );
  });

  it('sanitizes unpaired UTF-16 surrogates in URL fields instead of throwing', () => {
    const quote = createReplyQuote({
      messageId: 'm-\uD83D',
      text: 'quoted body',
      matchText: '\uD83D hint',
      prefix: '\uD83D',
      suffix: '\uDE00',
      recordId: 'r-\uDE00',
    });
    expect(quote).not.toBeNull();
    expect(() => encodeReplyQuoteHref(quote!)).not.toThrow();

    const expanded = expandPromptWithReplyQuotes([quote!], 'follow up');
    const parsed = parseReplyQuotesFromMessage(expanded);
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.messageId).toBe('m-\uFFFD');
    expect(parsed.quotes[0]?.recordId).toBe('r-\uFFFD');
    expect(parsed.body).toBe('follow up');
  });

  it('rejects message IDs whose shortest encoded quote link exceeds the href bound', () => {
    const boundary = createReplyQuote({
      messageId: '中'.repeat(225),
      text: 'quoted body',
    })!;
    expect(boundary).not.toBeNull();
    const href = encodeReplyQuoteHref(boundary);
    expect(href).toHaveLength(2041);
    expect(parseReplyQuoteHref(href)?.messageId).toBe(boundary.messageId);

    const tooLong = createReplyQuote({
      messageId: '中'.repeat(226),
      text: 'quoted body',
    });
    expect(tooLong).toBeNull();
  });
});
