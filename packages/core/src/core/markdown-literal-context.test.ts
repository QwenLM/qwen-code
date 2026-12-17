/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Lexer, type Token, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import {
  MarkdownLiteralContextTracker,
  measureLeadingIndent,
} from './markdown-literal-context.js';

/**
 * Oracle helper using `marked`'s real CommonMark Lexer: appends a sentinel
 * line (`SENTINEL`) and checks whether `marked` places it inside a `code` or
 * `html` token (or inside an inline `codespan` token).
 */
function markedSeesLineAsLiteral(prefix: string, indent = ''): boolean {
  const sentinel = 'SENTINEL_MARKER_XYZ';
  const doc = `${prefix}\n${indent}${sentinel}`;
  const tokens = Lexer.lex(doc);

  const walk = (list: Token[], inLiteral: boolean): boolean | undefined => {
    for (const token of list) {
      const nextLiteral =
        inLiteral ||
        token.type === 'code' ||
        token.type === 'html' ||
        token.type === 'codespan';
      if (
        'raw' in token &&
        typeof token.raw === 'string' &&
        token.raw.includes(sentinel)
      ) {
        if (nextLiteral) return true;
        if (
          'tokens' in token &&
          Array.isArray((token as Tokens.Generic).tokens)
        ) {
          const child = walk(
            (token as Tokens.Generic).tokens as Token[],
            false,
          );
          if (child !== undefined) return child;
        }
        return false;
      }
    }
    return undefined;
  };

  return walk(tokens, false) ?? false;
}

describe('MarkdownLiteralContextTracker', () => {
  it('matches marked Lexer oracle across fenced, indented, inline, and HTML blocks', () => {
    const cases: Array<{ prefix: string; indent?: string; expected: boolean }> =
      [
        // Closed inline code & fences -> prose
        { prefix: 'Run `demo` first.\nDone.', expected: false },
        { prefix: 'Run `demo`', expected: false },
        { prefix: 'Fix `Promise<void>` in `App.tsx`.', expected: false },
        { prefix: '```ts\nconst x = 1;\n```\nDone.', expected: false },
        { prefix: '```tsx\nreturn <div>ok</div>;\n```', expected: false },
        { prefix: '~~~py\nx = 1\n~~~', expected: false },
        // Open fences -> literal
        { prefix: '```xml', expected: true },
        { prefix: '~~~', expected: true },
        { prefix: '````md\n```', expected: true },
        // Indented code blocks vs lazy continuation
        { prefix: 'Sample:\n', indent: '    ', expected: true },
        { prefix: 'Sample:\n', indent: '\t', expected: true },
        { prefix: 'Sample:', indent: '    ', expected: false },
        { prefix: 'Sample:\n\n    code', indent: '    ', expected: true },
        { prefix: 'Sample:\n\n    code\n', indent: '    ', expected: true },
        { prefix: 'Sample:\n\n    code\n\nDone.', expected: false },
        { prefix: 'Heading\n=======', indent: '    ', expected: true },
        { prefix: '---', indent: '    ', expected: true },
        // Raw HTML blocks (Types 1-6): active vs closed
        { prefix: 'Example:\n<pre>', expected: true },
        { prefix: 'Example:\n<pre>done</pre>', expected: false },
        { prefix: 'Example:\n<textarea>', expected: true },
        { prefix: 'Example:\n<script>', expected: true },
        { prefix: 'Example:\n<!--', expected: true },
        { prefix: 'Example:\n<!-- closed -->', expected: false },
        { prefix: 'Example:\n\n<?xml', expected: true },
        { prefix: 'Example:\n\n<![CDATA[', expected: true },
        { prefix: 'Example:\n<div>', expected: true },
        { prefix: 'Example:\n<th colspan="2">', expected: true },
        { prefix: 'Example:\n</div>', expected: true },
        { prefix: 'Example:\n<div>hi</div>\n', expected: false },
        { prefix: 'Example:\n<div>hi</div>\n\nDone.', expected: false },
        // Non-HTML prefix like `<prefix>` must not trigger `<pre>` Type 1 block
        { prefix: 'Use <prefix> here.', expected: false },
      ];

    for (const { prefix, indent = '', expected } of cases) {
      expect(markedSeesLineAsLiteral(prefix, indent)).toBe(expected);

      // Whole-string feed
      const whole = new MarkdownLiteralContextTracker();
      whole.feed(prefix + '\n');
      expect(whole.isLineInLiteralContext(measureLeadingIndent(indent))).toBe(
        expected,
      );

      // Character-by-character feed
      const streamed = new MarkdownLiteralContextTracker();
      for (const ch of prefix + '\n') {
        streamed.feed(ch);
      }
      expect(
        streamed.isLineInLiteralContext(measureLeadingIndent(indent)),
      ).toBe(expected);
    }
  });

  it('tracks CommonMark Types 3 and 5 HTML blocks interrupting paragraphs', () => {
    for (const prefix of ['Example:\n<?xml', 'Example:\n<![CDATA[']) {
      const tracker = new MarkdownLiteralContextTracker();
      for (const ch of prefix + '\n') {
        tracker.feed(ch);
      }
      expect(tracker.inHtmlBlock).toBe(true);
    }
  });

  it('tracks long Type 1 HTML block end tags past MAX_LINE_PREFIX in O(1) memory', () => {
    const longPre = `<pre>${'a'.repeat(400)}</pre>\n`;
    const tracker = new MarkdownLiteralContextTracker();
    for (const ch of longPre) {
      tracker.feed(ch);
    }
    expect(tracker.inHtmlBlock).toBe(false);
  });

  it('closes a Type 6 block at its own tag boundary when opted in', () => {
    const feedOptedIn = (text: string): boolean => {
      const tracker = new MarkdownLiteralContextTracker({
        endHtmlBlockAtCloseTag: true,
      });
      for (const ch of text) {
        tracker.feed(ch);
      }
      return tracker.inHtmlBlock;
    };

    // `</picture>` is not a `</p>` boundary, so the `<p>` block stays open.
    expect(feedOptedIn('<p><picture></picture>\n')).toBe(true);
    // A closed element leaves nothing open, on its start line or a later one,
    // and past MAX_LINE_PREFIX too.
    expect(feedOptedIn('<div>Done.</div>\n')).toBe(false);
    expect(feedOptedIn(`<div>${'a'.repeat(400)}</div>\n`)).toBe(false);
    expect(feedOptedIn('<details><summary>x</summary></details>\n')).toBe(
      false,
    );
    expect(feedOptedIn('<div>\nExample.\n</div>\n')).toBe(false);
    expect(feedOptedIn('<custom-tag>\nExample.\n</custom-tag>\n')).toBe(false);
    expect(feedOptedIn('<div/>\n')).toBe(false);
    expect(feedOptedIn('<hr>\n')).toBe(false);
    expect(feedOptedIn('</div>\n')).toBe(false);
    // Still open while the element has not closed.
    expect(feedOptedIn('<div>\nExample.\n')).toBe(true);

    // The CommonMark default is untouched: a Type 6 block ends at a blank line.
    const kept = new MarkdownLiteralContextTracker();
    kept.feed('<div>Done.</div>\n');
    expect(kept.inHtmlBlock).toBe(true);
    kept.feed('More.\n</div>\n');
    expect(kept.inHtmlBlock).toBe(true);
  });
});
