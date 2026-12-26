/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';
import { extractCommentExcerpt } from './pr-comment-insights.js';

/**
 * Rendered-semantics fixtures for the excerpt extractor: the preview must show
 * what a rendered GitHub comment shows and never what it keeps collapsed.
 * Ground truth follows CommonMark + HTML raw-text/attribute rules, not a
 * hand-rolled tag model.
 */
describe('extractCommentExcerpt rendered semantics', () => {
  it('ignores a closer inside a quoted attribute value', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<img alt="\n</details>\n">\nSecret collapsed line\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('treats an unterminated attribute quote as swallowing the remainder', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<img alt="\n</details>\nSecret collapsed line\n</details>\n\nVisible request',
      ),
    ).toBe('Logs');
  });

  it('drops raw-text element bodies and keeps the visible line after them', () => {
    expect(
      extractCommentExcerpt('<textarea>hidden note</textarea>\nReal text here'),
    ).toBe('Real text here');
    expect(extractCommentExcerpt('<title>hidden</title>\nReal text here')).toBe(
      'Real text here',
    );
    expect(
      extractCommentExcerpt('Hello <script>var s="internal"</script> world'),
    ).toBe('Hello world');
  });

  it('keeps expanded details visible and collapsed details hidden', () => {
    expect(
      extractCommentExcerpt(
        '<details open>\n<summary>Summary line</summary>\nExpanded body line\n</details>',
      ),
    ).toBe('Summary line');
    expect(
      extractCommentExcerpt('<details open>\nExpanded body line\n</details>'),
    ).toBe('Expanded body line');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\nHidden body\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('does not let a literal closer inside pre reopen a collapsed body', () => {
    // pre is NOT a raw-text element: the closer inside it really closes the
    // details, so the line after it is visible in the rendered comment.
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<pre>\n</details>\nSecret collapsed line\n</pre>\n</details>\n\nVisible request',
      ),
    ).toBe('Secret collapsed line');
  });

  it('ignores commented-out summaries and commented closers', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<!-- <summary>Commented summary</summary> -->\nHidden body\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<!-- </details> -->\nHidden body\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('lets an unclosed fence swallow the remainder so hidden lines stay hidden', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n```\nunclosed fence\nSecret collapsed line\n</details>\n\nVisible request',
      ),
    ).toBe('Logs');
  });

  it('skips a collapsed preamble larger than the scan window after a divider', () => {
    expect(
      extractCommentExcerpt(
        '---\n\n<details>\n<summary>Logs</summary>\n' +
          'x'.repeat(5000) +
          '\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('keeps visible prose with stray fence characters and code-span content', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\nHidden body\n</details>\n\nVisible ~ sentence',
      ),
    ).toBe('Visible ~ sentence');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\nHidden body\n</details>\n\nVisible ` sentence',
      ),
    ).toBe('Visible ` sentence');
    expect(extractCommentExcerpt('Use `</details>` carefully here')).toBe(
      'Use </details> carefully here',
    );
  });

  it('still skips matched backtick and tilde fences inside collapsed bodies', () => {
    for (const fence of ['```', '~~~']) {
      expect(
        extractCommentExcerpt(
          '<details>\n<summary>Logs</summary>\n\n' +
            fence +
            '\n</details>\n' +
            fence +
            '\nsecret\n</details>\n\nVisible request',
        ),
      ).toBe('Visible request');
    }
  });

  it('keeps the summary fallback and the summary-less undefined contract', () => {
    expect(
      extractCommentExcerpt(
        '<details><summary>Logs</summary>\nHidden body\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt('<details>\nHidden body\n</details>'),
    ).toBeUndefined();
    expect(
      extractCommentExcerpt('<script>var s = 1;</script>\nReal text'),
    ).toBe('Real text');
  });

  it('bounds the summary scan on an opener flood instead of scanning the whole body', () => {
    const flood =
      '<details>\n<summary>Logs</summary>\n' +
      '<summary'.repeat(7000) +
      '\n'.repeat(7000);
    const started = Date.now();
    const excerpt = extractCommentExcerpt(flood);
    const elapsedMs = Date.now() - started;
    expect(excerpt).toBe('Logs');
    expectWithinLatencyBudget(elapsedMs, 500, { poolMultiplier: 20 });
  });

  it('ignores a closer inside a raw-text textarea when finding the block end', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<textarea>\n</details>\nSecret collapsed line\n</textarea>\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('does not end a collapsed block at a nested expanded details closer', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<details open>\nInner visible\n</details>\nOuter hidden line\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('treats backticks as literal text in a raw-HTML-block summary fallback', () => {
    // Backticks are literal in an HTML block: the nested <details> and comment
    // are real HTML constructs, so the renderer's leading line is "Fix `".
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary>Fix `<details>` and `<!-- foo -->`</summary>hidden</details>',
      ),
    ).toBe('Fix `');
  });

  it('collects a multi-block summary whose text is its own paragraph', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\nLogs\n</summary>\nhidden\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>\n\nLogs\n</summary>\nhidden\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\nLogs</summary></details>',
      ),
    ).toBe('Logs');
  });

  it('keeps Markdown code-span semantics for a multi-block summary paragraph', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>\n\nUse `<details>` tag\n\n</summary>\nhidden\n</details>',
      ),
    ).toBe('Use <details> tag');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\n`<summary>FAKE</summary>`\n</summary>\nhidden\n</details>',
      ),
    ).toBe('<summary>FAKE</summary>');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\nLogs `</summary>` still visible\n</details>',
      ),
    ).toBe('Logs </summary> still visible');
  });

  it('keeps private-use characters literal in a raw-HTML summary', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary>P \uE000 `<details>`</summary>hidden</details>',
      ),
    ).toBe('P \uE000 `');
  });

  it('keeps visible text after list-embedded or formatting-wrapped collapsed closers', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>Logs</summary>\n\n- one\n- two\n</details>\n\nPublic reply',
      ),
    ).toBe('Public reply');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n- one\n- two\n</details>\n\nPublic reply',
      ),
    ).toBe('Public reply');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>Logs</summary>\n\nSECRETHIDDEN **</details>** VISIBLEMARK',
      ),
    ).toBe('VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>Logs</summary>\n\nSECRETHIDDEN <span></details></span> VISIBLEMARK',
      ),
    ).toBe('VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\nSECRETHIDDEN [</details>](https://x)\n</details>\n\nVISIBLEMARK',
      ),
    ).toBe('VISIBLEMARK');
  });

  it('renders block-level summary fallbacks without raw Markdown markers', () => {
    const blockSummaries: Array<[string, string]> = [
      ['- item', 'item'],
      ['1. item', 'item'],
      ['| a | b |\n| --- | --- |', 'a'],
      ['```js\nrun\n```', 'run'],
    ];
    for (const [summary, expected] of blockSummaries) {
      expect(
        extractCommentExcerpt(
          `<div></div>\n<details>\n<summary>\n\n${summary}\n\n</summary>hidden</details>`,
        ),
      ).toBe(expected);
      expect(
        extractCommentExcerpt(
          `<details>\n<summary>\n\n${summary}\n\n</summary>hidden</details>`,
        ),
      ).toBe(expected);
    }
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\nLogs **</summary>** still\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>\n\nLogs **</summary>** still\n</details>',
      ),
    ).toBe('Logs');
  });

  it('keeps literal backticks and emphasis in raw HTML-block summaries', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary>Use `npm test` now</summary>hidden</details>',
      ),
    ).toBe('Use `npm test` now');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary><!-- secret -->Visible <script>hidden</script>Tail</summary>hidden</details>',
      ),
    ).toBe('Visible Tail');
  });

  it('masks a 65 KB attribute-quote flood in linear time', () => {
    const flood =
      '<details>\n<summary>Logs</summary>\n' +
      '<img alt="</details>">\n'.repeat(3000) +
      'Secret collapsed line\n</details>\n\nVisible request';
    const started = Date.now();
    const excerpt = extractCommentExcerpt(flood);
    const elapsedMs = Date.now() - started;
    expect(excerpt).toBe('Visible request');
    expectWithinLatencyBudget(elapsedMs, 500, { poolMultiplier: 20 });
  });

  it('masks a 65 KB raw-text block flood in linear time', () => {
    const flood =
      '<details>\n<summary>Logs</summary>\n' +
      '<script>var a = 1;</script>\n'.repeat(2500) +
      'Secret collapsed line\n</details>\n\nVisible request';
    const started = Date.now();
    const excerpt = extractCommentExcerpt(flood);
    const elapsedMs = Date.now() - started;
    expect(excerpt).toBe('Visible request');
    expectWithinLatencyBudget(elapsedMs, 500, { poolMultiplier: 20 });
  });

  it('scans a 65 KB less-than-dense body in linear time', () => {
    const flood = '<details>\n<summary>Logs</summary>\n' + '<'.repeat(65_536);
    const started = Date.now();
    const excerpt = extractCommentExcerpt(flood);
    const elapsedMs = Date.now() - started;
    expect(excerpt).toBe('Logs');
    expectWithinLatencyBudget(elapsedMs, 500, { poolMultiplier: 20 });
  });

  it('keeps a visible line after a strikethrough-wrapped closer', () => {
    // `~~</details>~~` is strikethrough, not a code span: inside the HTML block
    // the closer is literal and really closes the details, so the line after it
    // is visible. Tildes must never be masked as code-span delimiters.
    expect(
      extractCommentExcerpt('<details>\n~~</details>~~\n\nVisible request'),
    ).toBe('Visible request');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n~~</details>~~\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('treats data-open as collapsed, not the boolean open attribute', () => {
    expect(
      extractCommentExcerpt(
        '<details data-open>\nSecret collapsed line\n</details>',
      ),
    ).toBeUndefined();
    expect(
      extractCommentExcerpt(
        '<details data-open>\n<summary>Logs</summary>\nSecret\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt('<details open>\nVisible expanded\n</details>'),
    ).toBe('Visible expanded');
    // `open` must be an attribute NAME, not a substring or a quoted value, and
    // the boolean attribute expands regardless of its value.
    expect(
      extractCommentExcerpt('<details title="open">\nSecret\n</details>'),
    ).toBeUndefined();
    expect(
      extractCommentExcerpt('<details x-open>\nSecret\n</details>'),
    ).toBeUndefined();
    expect(
      extractCommentExcerpt(
        '<details open=false>\nVisible expanded\n</details>',
      ),
    ).toBe('Visible expanded');
  });

  it('keeps visible text sharing an HTML block token with a non-leading collapsed details', () => {
    expect(
      extractCommentExcerpt(
        '<div>Visible request</div>\n<details>\n<summary>Logs</summary>\nhidden\n</details>',
      ),
    ).toBe('Visible request');
  });

  it('does not return a summary nested inside an already-collapsed block', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<details>\n<summary>Inner</summary>\ninner hidden\n</details>\nouter hidden\n</details>',
      ),
    ).toBeUndefined();
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Outer</summary>\n<details>\n<summary>Inner</summary>\nx\n</details>\n</details>',
      ),
    ).toBe('Outer');
  });

  it('collects a summary split from its closer across HTML block tokens', () => {
    // Blank lines inside the details split it into multiple HTML block tokens;
    // the non-leading collapsed region's summary must still be collected when
    // the closer arrives in a later token.
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>Logs</summary>\n\nhidden\n\n</details>',
      ),
    ).toBe('Logs');
  });

  it('keeps the open-tag stack across tokens so a nested expanded closer cannot end the outer collapsed block', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\nLogs\n<details open>\n\nVisible inner\n\n</details>\n\nHidden after inner\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('masks a fence indented 1-3 spaces (CommonMark) inside a collapsed body', () => {
    // Tilde fences are not covered by the backtick code-span rule, so this
    // isolates the fence-indent recognition (opening and closing).
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n  ~~~\n</details>\n  ~~~\nsecret\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('strips block tags outside the common set instead of emitting raw markup', () => {
    expect(extractCommentExcerpt('<section>\n\nRetry loop fixed.')).toBe(
      'Retry loop fixed.',
    );
    expect(extractCommentExcerpt('<aside>Side note</aside>')).toBe('Side note');
    // Inline tags outside both the block list and the old common set must also
    // be stripped inside a block token, not emitted verbatim.
    expect(
      extractCommentExcerpt('<div><mark>Highlighted fix</mark></div>'),
    ).toBe('Highlighted fix');
    expect(extractCommentExcerpt('<div>a <small>small</small> b</div>')).toBe(
      'a small b',
    );
  });

  it('decodes the full HTML5 named table and remaps numeric C1 references (windows-1252)', () => {
    expect(extractCommentExcerpt('&copy; 2026 &reg;')).toBe('© 2026 ®');
    // &#150; (0x96) remaps to U+2013 en dash, not a control char the sanitizer deletes.
    expect(extractCommentExcerpt('Page 2&#150;3')).toBe('Page 2–3');
    expect(extractCommentExcerpt('a&#147;b&#148;c')).toBe('a“b”c');
    // A genuine control numeric reference is still stripped after decoding.
    expect(extractCommentExcerpt('x&#7;y')).toBe('xy');
  });

  it('counts a nested opener longer than 256 characters', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<details ' +
          'x'.repeat(300) +
          '>\ninner\n</details>\nHidden outer\n</details>\n\nVisible request',
      ),
    ).toBe('Visible request');
  });

  it('collects a summary written inside backticks in an HTML block', () => {
    // Inside a CommonMark HTML block backticks are literal, so the <summary>
    // tag is real; the renderer shows FAKESUMMARY as the collapsed summary.
    expect(
      extractCommentExcerpt(
        '<details>\n`<summary>FAKESUMMARY</summary>`\nhidden\n</details>',
      ),
    ).toBe('FAKESUMMARY');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n`<summary>FAKESUMMARY</summary>`\nhidden\n</details>',
      ),
    ).toBe('FAKESUMMARY');
  });

  it('treats backticked or fenced tags inside an HTML block as literal HTML', () => {
    for (const inner of [
      '`<details>`\nSECRETHIDDEN',
      '``<details>``\nSECRETHIDDEN',
      '```\n<details>\nSECRETHIDDEN\n```',
      '~~~\n<details>\nSECRETHIDDEN\n~~~',
    ]) {
      expect(
        extractCommentExcerpt(
          `<details>\n${inner}\n</details>\nVISIBLEMARK leaked?`,
        ),
      ).toBeUndefined();
    }
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n`<details>`\nSECRETHIDDEN\n</details>\nVISIBLEMARK leaked?',
      ),
    ).toBeUndefined();
  });

  it('keeps visible text after a literal closer wrapped in backticks inside an HTML block', () => {
    expect(
      extractCommentExcerpt(
        '<details>\nUse `</details>` literally\nVISIBLEMARK after',
      ),
    ).toBe('` literally VISIBLEMARK after');
  });

  it('drops inert template content', () => {
    expect(
      extractCommentExcerpt(
        'VISIBLEMARK <template>SECRETHIDDEN</template> after',
      ),
    ).toBe('VISIBLEMARK after');
  });

  it('matches the HTML parser for details tags inside a leading summary', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Fix `<details>` here</summary>\nSECRETHIDDEN\n</details>\n\nVISIBLEMARK request',
      ),
    ).toBe('VISIBLEMARK request');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Fix `</details>` here</summary>\nSECRETHIDDEN\n</details>\n\nVISIBLEMARK request',
      ),
    ).toBe('` here SECRETHIDDEN');
    expect(
      extractCommentExcerpt(
        '<details><summary>A </details> B</summary>Hidden</details>',
      ),
    ).toBe('BHidden');
  });

  it('handles CRLF line endings like LF in HTML blocks and blank lines', () => {
    const body = [
      '<details>',
      '<summary>Build log</summary>',
      'SECRETHIDDEN only-inside-collapsed-details',
      '',
      'Now the fix handles `</details>` in prose',
      'VISIBLEMARK',
      '',
    ].join('\r\n');
    expect(extractCommentExcerpt(body)).toBe('Build log');
    expect(extractCommentExcerpt(body.replace(/\r\n/g, '\n'))).toBe(
      'Build log',
    );
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '<summary>Build log</summary>',
          'SECRETHIDDEN only-inside-collapsed-details',
          '',
          '- Now the fix handles `</details>` in a list',
          '- VISIBLEMARK',
          '',
        ].join('\r\n'),
      ),
    ).toBe('Build log');
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '<summary>Logs</summary>',
          '',
          '```js',
          'const x = `</details>`;',
          '```',
          '',
          '</details>',
          '',
          'VISIBLEMARK request',
          '',
        ].join('\r\n'),
      ),
    ).toBe('VISIBLEMARK request');
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '',
          'Run `stray',
          '---',
          'before </details> after `close',
          '',
        ].join('\r\n'),
      ),
    ).toBe('after `close');
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '<summary>Logs</summary>',
          '',
          'Run `stray',
          '',
          'before </details> after `close',
          '',
        ].join('\r\n'),
      ),
    ).toBe('after `close');
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '<summary>Logs</summary>',
          '',
          '<x-note>',
          '`</details>`',
          'SECRETHIDDEN',
          '',
          'VISIBLE request',
          '',
        ].join('\r\n'),
      ),
    ).toBe('` SECRETHIDDEN');
    expect(
      extractCommentExcerpt(
        [
          '<details>',
          '<summary>Logs</summary>',
          '',
          '```',
          'code',
          '```',
          '<div>',
          '`</details>`',
          '',
          'VISIBLE request',
          '',
        ].join('\r\n'),
      ),
    ).toBe('`');
  });

  it('hides raw HTML declaration blocks and preserves visible text around them', () => {
    expect(
      extractCommentExcerpt(
        '<?php echo 1;\nSECRETHIDDEN\nplain text line here',
      ),
    ).toBeUndefined();
    expect(extractCommentExcerpt('<?php echo 1; ?>\nVISIBLE after')).toBe(
      'VISIBLE after',
    );
    expect(
      extractCommentExcerpt('<?php echo 1; ?> VISIBLE same line\nNEXT'),
    ).toBe('VISIBLE same line NEXT');
    expect(extractCommentExcerpt('<!DOCTYPE html>\nVISIBLE after')).toBe(
      'VISIBLE after',
    );
    expect(extractCommentExcerpt('<!DOCTYPE html>')).toBeUndefined();
    expect(extractCommentExcerpt('<![CDATA[foo]]>\nVISIBLE line after')).toBe(
      'VISIBLE line after',
    );
    expect(
      extractCommentExcerpt('<![CDATA[\nhidden\n]]>\nVISIBLE line after'),
    ).toBe('VISIBLE line after');
    expect(extractCommentExcerpt('<![cdata[foo]]>\nVISIBLE after')).toBe(
      'VISIBLE after',
    );
    expect(extractCommentExcerpt('<![Cdata[\nhidden\n]]>\nVISIBLE after')).toBe(
      'VISIBLE after',
    );
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n<![cdata[\n</details>\nSECRETHIDDEN collapsed line\n]]>\n',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n<![Cdata[\n</details>\nSECRETHIDDEN\n]]>\n',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<details><summary>Logs</summary>\n\n<?php echo 1;\nSECRETHIDDEN\n\nVISIBLE after\n</details>',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<details><summary>Logs</summary>\n\n<?php\nSECRET\n?>\n</details>\n\nVISIBLE after',
      ),
    ).toBe('VISIBLE after');
  });

  it('returns the first visible table cell instead of pipe-separated row syntax', () => {
    expect(
      extractCommentExcerpt(
        '| a | b |\n| --- | --- |\n| c | d |\n\nVISIBLE after',
      ),
    ).toBe('a');
  });

  it('treats a type-7 HTML block line as raw HTML context', () => {
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n\n<x-note>\n`</details>`\nSECRETHIDDEN\n\nVISIBLE request',
      ),
    ).toBe('` SECRETHIDDEN');
  });

  it('collects the leading renderer line when a summary nests another details', () => {
    // The renderer's first visible line is the outer summary's leading text;
    // pairing the outer summary with the inner closer used to expose HIDDEN.
    expect(
      extractCommentExcerpt(
        '<details><summary>S<details><summary>B</summary>X</details>HIDDEN</details>',
      ),
    ).toBe('S');
    expect(
      extractCommentExcerpt(
        '<details><summary>S<details><summary>B</summary>X</details>HIDDEN</summary></details>',
      ),
    ).toBe('S');
    expect(
      extractCommentExcerpt(
        '<details><summary>S<details><summary>B</summary>X</details>HIDDEN</details>\n\n<details><summary>Next</summary>hidden</details>',
      ),
    ).toBe('S');
    // A summary that is only a nested collapsed details still shows the inner
    // summary, and a stray later closer after a blank line cannot swallow the
    // enclosing block's visible prose.
    expect(
      extractCommentExcerpt(
        '<details><summary><details><summary>B</summary>X</details></summary></details>',
      ),
    ).toBe('B');
    expect(
      extractCommentExcerpt(
        '<details><summary><details>X</details>Visible</summary></details>',
      ),
    ).toBe('Visible');
    expect(
      extractCommentExcerpt(
        '<details><summary><details><summary>B</summary>X</details>Visible</summary></details>',
      ),
    ).toBe('B');
    expect(
      extractCommentExcerpt(
        '<details><summary>S<details><summary>B</summary>X</details>HIDDEN</details>\n\nVISIBLE tail',
      ),
    ).toBe('VISIBLE tail');
    expect(
      extractCommentExcerpt(
        '<details><summary>S<details><summary>B</summary>X</details>HIDDEN</details>\n\nVISIBLE </summary> text',
      ),
    ).toBe('VISIBLE text');
    expect(
      extractCommentExcerpt(
        '<details><summary><details>\n\nRun `npm test\n</details>\n\nVISIBLE after\n\nThanks `bye`</summary>hidden</details>',
      ),
    ).toBe('VISIBLE after');
  });

  it('bounds code-span pairing to one Markdown block', () => {
    const body =
      '<details>\n\nRun `npm test to reproduce\n</details>\n\n' +
      'Visible after closer\n\nThanks `bye`';
    expect(extractCommentExcerpt(body)).toBe('Visible after closer');
    expect(extractCommentExcerpt(body.replace(/`bye`/, 'bye'))).toBe(
      'Visible after closer',
    );
    expect(
      extractCommentExcerpt('Run `npm test\n# Heading\nvisible `end`'),
    ).toBe('Run `npm test');
    expect(
      extractCommentExcerpt('Run `npm test\n```js\nconst x = `end`;\n```'),
    ).toBe('Run `npm test');
    // An unmatched backtick in one block must not mask the real details closer
    // when a blank line, heading, fence, list, HTML block or HTML comment
    // separates it from a later backtick.
    expect(
      extractCommentExcerpt(
        '<details>\n\nRun `stray\n\nbefore </details> after `close',
      ),
    ).toBe('after `close');
    for (const breaker of [
      '# Heading\n',
      '```js\ncode\n```\n',
      '- item\n',
      '<div>x</div>\n',
      '<!-- c -->\n',
    ]) {
      expect(
        extractCommentExcerpt(
          '<details>\n\nRun `stray\n' +
            breaker +
            'before </details> after `close',
        ),
      ).toBe('after `close');
    }
    // A backtick run only pairs with an equal-length run.
    expect(
      extractCommentExcerpt(
        '<details>\n\nRun `stray\nbefore </details> after ``close``',
      ),
    ).toBe('after close');
    expect(
      extractCommentExcerpt(
        '<details>\n\nRun ``stray\nbefore </details> after `close`',
      ),
    ).toBe('after close');
  });

  it('boundaries block-level tags when stripping but keeps inline prose intact', () => {
    expect(
      extractCommentExcerpt(
        '<div>Fix A</div><details>log</details><div>Fix B</div>',
      ),
    ).toBe('Fix A');
    expect(
      extractCommentExcerpt(
        'Fix this <details><summary>Logs</summary>secret stack</details> please',
      ),
    ).toBe('Fix this please');
    // An inline region removed inside a block's prose must not split that prose.
    expect(
      extractCommentExcerpt(
        '<div>Fix this <details><summary>s</summary>x</details> please</div>',
      ),
    ).toBe('Fix this please');
  });

  it('keeps trailing delimiters in a raw HTML-block summary literal', () => {
    const cases: Array<[string, string, string]> = [
      ['a**', '**b', 'a**'],
      ['Logs *', '* still', 'Logs *'],
      ['Logs _', '_ still', 'Logs _'],
      ['Logs ~', '~ still', 'Logs ~'],
      ['a***', '***b', 'a***'],
      ['Use **bold**', '** hidden', 'Use **bold**'],
    ];
    for (const [summary, body, expected] of cases) {
      expect(
        extractCommentExcerpt(
          `<div></div>\n<details><summary>${summary}</summary>${body}</details>`,
        ),
      ).toBe(expected);
    }
  });

  it('falls back to direct summaries when a non-leading collapsed region stays open', () => {
    const fallbackCells = [
      '<div></div>\n<details>\n<summary>Logs</summary>\nHidden body',
      '<div></div>\n<details>\n<summary>Logs</summary>\n<!-- </details> --> VISIBLEMARK',
      '<div></div>\n<details>\n<summary>Logs</summary>\n<textarea></details></textarea> VISIBLEMARK',
      '<div></div>\n<details>\n<summary>Logs</summary>\n\n| a | b |\n| --- | --- |\n| SECRET | </details> |\n\nVISIBLEMARK',
    ];
    for (const body of fallbackCells) {
      expect(extractCommentExcerpt(body)).toBe('Logs');
    }
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>Logs</summary>\n' +
          'x'.repeat(4200) +
          '\n</details>\n\nPUBLIC',
      ),
    ).toBe('PUBLIC');
    expect(
      extractCommentExcerpt('<details>\n<summary>Logs</summary>\nHidden body'),
    ).toBe('Logs');
  });

  it('keeps line boundaries and adjacent text faithful to the renderer', () => {
    expect(
      extractCommentExcerpt('<details open>\nSECRET </details> VISIBLEMARK'),
    ).toBe('SECRET');
    expect(
      extractCommentExcerpt(
        '<details open>\nSECRET **</details>** VISIBLEMARK',
      ),
    ).toBe('SECRET **');
    expect(
      extractCommentExcerpt('<details open>\nSECRET </summary> VISIBLEMARK'),
    ).toBe('SECRET VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary>Visible<script>hidden</script>Tail</summary>hidden</details>',
      ),
    ).toBe('VisibleTail');
    expect(
      extractCommentExcerpt('<div>Visible<script>hidden</script>Tail</div>'),
    ).toBe('VisibleTail');
    expect(extractCommentExcerpt('<div>Visible<!-- note -->Tail</div>')).toBe(
      'VisibleTail',
    );
  });

  it('separates multiple blocks accumulated inside a collapsed summary', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\n- item\n- item2\n\n</summary>hidden</details>',
      ),
    ).toBe('item');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\n- item1\n- item2\n\nAfter list\n\n</summary>hidden</details>',
      ),
    ).toBe('item1');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\n# Title\n\nBody text\n\n</summary>hidden</details>',
      ),
    ).toBe('Title');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>\n\n- item\n- item2\n\n</summary>hidden</details>',
      ),
    ).toBe('item');
  });

  it('only uses a direct-child summary as the collapsed fallback', () => {
    for (const wrapper of [
      '<strong><summary>Logs</summary></strong>',
      '<blockquote><summary>Logs</summary></blockquote>',
      '<span><summary>Logs</summary></span>',
      '<div><summary>Logs</summary></div>',
      '<section><summary>Logs</summary></section>',
      '<table><tr><td><summary>Logs</summary></td></tr></table>',
    ]) {
      expect(
        extractCommentExcerpt(`<div></div>\n<details>\n${wrapper}\nHidden`),
      ).toBeUndefined();
    }
    expect(
      extractCommentExcerpt(
        '<details><strong><summary>Logs</summary></strong>Hidden</details>',
      ),
    ).toBeUndefined();
    // A <p> start tag is implicitly closed by <summary> in HTML parsing.
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<p><summary>Logs</summary></p>\nHidden',
      ),
    ).toBe('Logs');
    // Only the first direct-child summary is the disclosure label, even empty.
    expect(
      extractCommentExcerpt(
        '<details><summary></summary><summary>B</summary>Hidden</details>',
      ),
    ).toBeUndefined();
  });

  it('matches rendered line boundaries and soft breaks for summaries and details', () => {
    expect(
      extractCommentExcerpt('Hello <details open>Body</details> World'),
    ).toBe('Hello');
    expect(extractCommentExcerpt('Inline <details open>X</details> tail')).toBe(
      'Inline',
    );
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n```\n</details>\n```\nVISIBLEMARK',
      ),
    ).toBe('``` VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<pre></details></pre>\nSECRETMARK\n</details>\nVISIBLEMARK',
      ),
    ).toBe('SECRETMARK VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n<div></details></div>\nSECRETMARK </pre> VISIBLEMARK',
      ),
    ).toBe('SECRETMARK VISIBLEMARK');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\nLine one\nLine two\n\n</summary>hidden</details>',
      ),
    ).toBe('Line one Line two');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary>\n\n> quote\n> more\n\n</summary>hidden</details>',
      ),
    ).toBe('quote more');
    expect(
      extractCommentExcerpt(
        '<details open>\n<summary>\n\nLogs\nSECRETMARK\n\n</summary>Hidden</details>',
      ),
    ).toBe('Logs SECRETMARK');
    expect(
      extractCommentExcerpt(
        '<details open><summary>Logs\nSECRETMARK</summary>Hidden</details>',
      ),
    ).toBe('Logs SECRETMARK');
    expect(
      extractCommentExcerpt(
        '<details open><summary>A<details><summary>B</summary>C</details>D</details>',
      ),
    ).toBe('AD');
  });

  it('preserves pre newlines, multiline inline HTML tags, foster-parented summaries, and headings', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary><pre>Line one\nLine two</pre></summary>Hidden',
      ),
    ).toBe('Line one');
    expect(extractCommentExcerpt('<pre>Line one\nLine two</pre>')).toBe(
      'Line one',
    );
    expect(
      extractCommentExcerpt('<div><pre>Line one\nLine two</pre></div>'),
    ).toBe('Line one');

    expect(
      extractCommentExcerpt('Start <span\nclass="x">hello</span> tail'),
    ).toBe('Start hello tail');
    expect(
      extractCommentExcerpt('Start <a\nhref="https://x">link</a> tail'),
    ).toBe('Start link tail');

    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<table><summary>Logs</summary></table>\nHidden',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<table><tbody><summary>Logs</summary></tbody></table>\nHidden',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<table><colgroup><summary>Logs</summary></colgroup></table>\nHidden',
      ),
    ).toBe('Logs');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<table><tr><td><summary>Logs</summary></td></tr></table>\nHidden',
      ),
    ).toBeUndefined();

    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary><h1>Title</h1>Body</summary>Hidden',
      ),
    ).toBe('Title');
    expect(
      extractCommentExcerpt(
        '<details>\n<summary>Logs</summary>\n</details>\n' +
          '<div>'.repeat(2000) +
          '</span>'.repeat(2000) +
          '\nVISIBLEMARK',
      ),
    ).toBe('VISIBLEMARK');
    expect(extractCommentExcerpt('<div>a&#10;b</div>')).toBe('a b');
    expect(extractCommentExcerpt('<div>a&#13;b</div>')).toBe('a b');
    expect(extractCommentExcerpt('<pre>a&#13;b</pre>')).toBe('ab');
    expect(extractCommentExcerpt('<pre>line1&#10;line2</pre>')).toBe('line1');
  });

  it('preserves listing/plaintext newlines and Markdown block-tag boundaries', () => {
    expect(extractCommentExcerpt('<listing>Line one\nLine two</listing>')).toBe(
      'Line one',
    );
    expect(extractCommentExcerpt('<LISTING>Line one\nLine two</LISTING>')).toBe(
      'Line one',
    );
    expect(
      extractCommentExcerpt('<plaintext>Line one\nLine two</plaintext>'),
    ).toBe('Line one');
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details>\n<summary><listing>Line one\nLine two</listing></summary>Hidden',
      ),
    ).toBe('Line one');
    expect(
      extractCommentExcerpt('<div><listing>Line one\nLine two</listing></div>'),
    ).toBe('Line one');

    expect(
      extractCommentExcerpt('Start <div\nclass="x">hello</div> tail'),
    ).toBe('Start');
    expect(extractCommentExcerpt('Alpha <br\nclass="x">Beta')).toBe('Alpha');
    expect(extractCommentExcerpt('Start <div class="x">hello</div> tail')).toBe(
      'Start',
    );
    expect(extractCommentExcerpt('Alpha <br class="x">Beta')).toBe('Alpha');
    expect(extractCommentExcerpt('Start <section>hello</section> tail')).toBe(
      'Start',
    );
    // Inline multiline tags and details keep their existing semantics.
    expect(
      extractCommentExcerpt('Start <span\nclass="x">hello</span> tail'),
    ).toBe('Start hello tail');
    expect(
      extractCommentExcerpt('Hello <details open>Body</details> World'),
    ).toBe('Hello');
    expect(
      extractCommentExcerpt(
        'Fix this <details><summary>Logs</summary>secret stack</details> please',
      ),
    ).toBe('Fix this please');
  });

  it('ignores stray closing block tags and whitespace tags inside comments or attributes', () => {
    for (const body of [
      'Hello </div> world',
      'Hello </section> world',
      'Before </h1> x after',
      'Before </ul> x after',
    ]) {
      expect(extractCommentExcerpt(body)).toBe(
        body.startsWith('Hello') ? 'Hello world' : 'Before x after',
      );
    }
    expect(extractCommentExcerpt('Hello </p> world')).toBe('Hello');
    expect(extractCommentExcerpt('Hello <!-- <pre> -->\nworld')).toBe(
      'Hello world',
    );
    expect(
      extractCommentExcerpt('Hello <span title="<pre>">x</span>\nworld'),
    ).toBe('Hello x world');
    expect(
      extractCommentExcerpt('Start <listing>Line one\nLine two</listing> tail'),
    ).toBe('Start');
    expect(
      extractCommentExcerpt(
        'Start <plaintext>Line one\nLine two</plaintext> tail',
      ),
    ).toBe('Start');
  });

  it('treats </br> as a line break and ignores <br> in comments or attributes', () => {
    expect(extractCommentExcerpt('Hello </br> world')).toBe('Hello');
    expect(extractCommentExcerpt('Hello <br> world')).toBe('Hello');
    expect(
      extractCommentExcerpt('Hello <details open>Body</details> World'),
    ).toBe('Hello');
    expect(
      extractCommentExcerpt('Hello <span title="<br>">x</span> world'),
    ).toBe('Hello x world');
    expect(
      extractCommentExcerpt('Hello <span title="<br/>">x</span> world'),
    ).toBe('Hello x world');
    expect(extractCommentExcerpt('Hello <!-- <br> --> world')).toBe(
      'Hello world',
    );
  });

  it('does not splice a <br> tag across removed comments or raw-text spans', () => {
    expect(
      extractCommentExcerpt('<div>\nHello <<!-- c -->br> world\n</div>'),
    ).toBe('Hello <br> world');
    expect(
      extractCommentExcerpt(
        '<div>\nHello <<script>x</script>br> world\n</div>',
      ),
    ).toBe('Hello <br> world');
    expect(
      extractCommentExcerpt('<div>\nHello  <!-- c -->  world\n</div>'),
    ).toBe('Hello world');
  });
});
