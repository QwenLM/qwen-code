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

  it('keeps code-span text in a non-leading collapsed summary fallback', () => {
    expect(
      extractCommentExcerpt(
        '<div></div>\n<details><summary>Fix `<details>` and `<!-- foo -->`</summary>hidden</details>',
      ),
    ).toBe('Fix <details> and <!-- foo -->');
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
});
