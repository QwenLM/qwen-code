/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TaskNotificationLeakFilter } from './task-notification-leak-filter.js';

const run = (chunks: string[]): { output: string; stripped: boolean } => {
  const filter = new TaskNotificationLeakFilter();
  let output = '';
  for (const chunk of chunks) {
    output += filter.accept(chunk);
  }
  output += filter.finish();
  return { output, stripped: filter.stripped };
};

const byChar = (text: string): string[] => [...text];

describe('TaskNotificationLeakFilter', () => {
  it('strips an orphaned background shell notification tail after prose', () => {
    const chunks = [
      'The background check has finished.\n',
      '</status>\n<summary>Example task completed.</summary>\n',
      '</task-notification>',
    ];
    expect(run(chunks)).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
    expect(run([chunks.join('')])).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
    expect(run(byChar(chunks.join('')))).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
  });

  it('strips a full task-notification envelope after prose across any framing', () => {
    const full =
      'The background check has finished.\n' +
      '<task-notification>\n' +
      '<task-id>shell-1</task-id>\n' +
      '<kind>shell</kind>\n' +
      '<status>completed</status>\n' +
      '<summary>Example task completed.</summary>\n' +
      '<command truncated="true">npm test</command>\n' +
      '<output-tail error="unreadable" />\n' +
      '<output-file>/tmp/shell-1.log</output-file>\n' +
      '</task-notification>';

    expect(run([full])).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
    expect(run(byChar(full))).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
  });

  it('strips a notification tail when prose contains inline backticks or a closed fence', () => {
    const withInlineCode =
      'The `npm test` check has finished.\n' +
      '</status>\n<summary>Example task completed.</summary>\n' +
      '</task-notification>';
    expect(run(byChar(withInlineCode))).toEqual({
      output: 'The `npm test` check has finished.',
      stripped: true,
    });

    const afterClosedFence =
      'Output:\n```txt\nok\n```\n' +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run(byChar(afterClosedFence))).toEqual({
      output: 'Output:\n```txt\nok\n```\n',
      stripped: true,
    });
  });

  it('preserves prose continuing after a stripped notification block', () => {
    const text =
      'The background check has finished.\n' +
      '<task-notification>\n<status>completed</status>\n<summary>Done.</summary>\n</task-notification>\n' +
      'Let me know if you want the full log.';
    expect(run([text])).toEqual({
      output:
        'The background check has finished.\nLet me know if you want the full log.',
      stripped: true,
    });
    expect(run(byChar(text))).toEqual({
      output:
        'The background check has finished.\nLet me know if you want the full log.',
      stripped: true,
    });
  });

  it('preserves the indentation of content following a stripped envelope', () => {
    const text =
      '<task-notification>\n<status>completed</status>\n</task-notification>\n\n    example\n';
    const expected = '    example\n';
    expect(run([text])).toEqual({ output: expected, stripped: true });
    expect(run(byChar(text))).toEqual({ output: expected, stripped: true });
  });

  it('handles CRLF splits without leaking a stray carriage return', () => {
    const chunks = [
      'The background check has finished.\r',
      '\n</status>\r\n<summary>Done.</summary>\r\n</task-notification>\r\n',
    ];
    expect(run(chunks)).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
    expect(run(byChar(chunks.join('')))).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
  });

  it('preserves Markdown fenced code blocks quoting task-notification XML', () => {
    const backtickFence =
      'Format:\n```xml\n<task-notification>\n<status>completed</status>\n' +
      '<summary>Example task completed.</summary>\n</task-notification>\n```';
    expect(run([backtickFence])).toEqual({
      output: backtickFence,
      stripped: false,
    });
    expect(run(byChar(backtickFence))).toEqual({
      output: backtickFence,
      stripped: false,
    });

    const tildeFence =
      'Format:\n~~~xml\n</status>\n<summary>Example</summary>\n</task-notification>\n~~~';
    expect(run(byChar(tildeFence))).toEqual({
      output: tildeFence,
      stripped: false,
    });
  });

  it('preserves CommonMark indented code blocks and multi-line inline code spans', () => {
    const indented =
      'Example:\n\n' +
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    </task-notification>';
    expect(run([indented])).toEqual({ output: indented, stripped: false });
    expect(run(byChar(indented))).toEqual({
      output: indented,
      stripped: false,
    });

    const inlineSpan =
      'Literal `snippet\n<task-notification>\n<status>completed</status>\n</task-notification>\n` end.';
    expect(run(byChar(inlineSpan))).toEqual({
      output: inlineSpan,
      stripped: false,
    });
  });

  it('preserves literal HTML, inline tag mentions, and unclosed notification tags', () => {
    const cases = [
      '<details><summary>Title</summary></details> Use the literal <analysis> tag in this example.',
      '<details>\n<summary>Title</summary>\nBody\n</details>',
      'Use <task-notification> and </task-notification> to report task completion.',
      'Line 1\n</task-notification> closes the envelope.',
      'The closing tag is:\n</task-notification>',
      'Line 1\n</task-notification>\nLine 3',
      'The background check has finished.\n<summary>Unclosed example without envelope closer.</summary>',
      'Hello\n',
    ];
    for (const sample of cases) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }
  });

  it('fails open when a candidate exceeds the hold budget', () => {
    const oversized =
      'Done.\n<task-notification>\n<result>' +
      'x'.repeat(17 * 1024) +
      '</result>\n</task-notification>';
    expect(run([oversized])).toEqual({ output: oversized, stripped: false });
    expect(
      run([
        oversized.slice(0, 100),
        oversized.slice(100, 10000),
        oversized.slice(10000),
      ]),
    ).toEqual({ output: oversized, stripped: false });
  });
});
