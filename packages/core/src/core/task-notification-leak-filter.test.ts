/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  TaskNotificationLeakFilter,
  TaskNotificationPartFilter,
} from './task-notification-leak-filter.js';

function run(chunks: string[]): { output: string; stripped: boolean } {
  const filter = new TaskNotificationLeakFilter();
  let output = '';
  for (const chunk of chunks) {
    output += filter.accept(chunk);
  }
  output += filter.finish();
  return { output, stripped: filter.stripped };
}

function byChar(text: string): string[] {
  return [...text];
}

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
    expect(run(byChar(chunks.join('')))).toEqual({
      output: 'The background check has finished.',
      stripped: true,
    });
  });

  it('strips orphaned tails starting at any in-tree child tag', () => {
    const samples = [
      'Done.\n<command>npm test</command>\n<cwd>/repo</cwd>\n</task-notification>',
      'Done.\n</kind>\n<status>completed</status>\n<summary>Done.</summary>\n</task-notification>',
      'Done.\n<output-tail error="unreadable" />\n</task-notification>',
      'Done.\n<remaining>0</remaining>\n<all-terminal>true</all-terminal>\n</task-notification>',
      'Done.\n</event-count>\n<summary>Tick.</summary>\n</task-notification>',
      'Done.\n<usage><total_tokens>10</total_tokens></usage>\n</task-notification>',
      'Done.\n<session-link>qwen-session://1</session-link>\n</task-notification>',
      'Done.\n<teammate>builder</teammate>\n<workspace>/repo</workspace>\n</task-notification>',
      'Done.\n<agent-id>explore</agent-id>\n</task-notification>',
    ];
    for (const sample of samples) {
      expect(run([sample])).toEqual({ output: 'Done.', stripped: true });
      expect(run(byChar(sample))).toEqual({ output: 'Done.', stripped: true });
    }
  });

  it('strips full envelopes from all in-tree notification producers across any framing', () => {
    // cli create-sub-session glues `<result>` onto the opener line, so a
    // multi-line result puts prose — not a child tag — on the first body line.
    const gluedMultilineResult =
      'Done.\n<task-notification><task-id>sub-1</task-id>' +
      '<status>completed</status><result>line one\nline two\nline three' +
      '</result></task-notification>';
    const producers = [
      // harness buildTaskNotificationXml with <agent-id>
      'Done.\n<task-notification>\n<task-id>12345</task-id>\n' +
        '<agent-id>explore</agent-id>\n<status>completed</status>\n' +
        '<summary>Finished.</summary>\n</task-notification>',
      // cli create-sub-session single-line envelope with <session-link> (32 KiB)
      'Done.\n<task-notification><task-id>sub-1</task-id>' +
        '<session-link>/s/1</session-link><result>' +
        'x'.repeat(32 * 1024) +
        '</result></task-notification>',
      gluedMultilineResult,
      // cli hosted-child-agent-session with <teammate>/<workspace>/<plan-approval-request>
      'Done.\n<task-notification>\n<teammate>builder</teammate>\n' +
        '<workspace>/repo</workspace>\n<plan-approval-request id="1">ok</plan-approval-request>\n' +
        '<result>' +
        'y'.repeat(40 * 1024) +
        '</result>\n</task-notification>',
      // harness goalCheckin with prose between tags
      'Done.\n<task-notification>\n<summary>Goal check-in</summary>\n' +
        'Progress prose inside envelope.\n</task-notification>',
    ];

    for (const sample of producers) {
      expect(run([sample])).toEqual({ output: 'Done.', stripped: true });
    }
    expect(run(byChar(producers[0]!))).toEqual({
      output: 'Done.',
      stripped: true,
    });
    expect(run(byChar(gluedMultilineResult))).toEqual({
      output: 'Done.',
      stripped: true,
    });
  });

  it('preserves prose and indentation continuing after a stripped block', () => {
    const mid =
      'The check finished.\n<task-notification>\n<status>completed</status>\n' +
      '</task-notification>\nLet me know if you want the full log.';
    expect(run([mid])).toEqual({
      output: 'The check finished.\nLet me know if you want the full log.',
      stripped: true,
    });
    expect(run(byChar(mid))).toEqual({
      output: 'The check finished.\nLet me know if you want the full log.',
      stripped: true,
    });

    const leading =
      '<task-notification>\n<status>completed</status>\n</task-notification>\n\n    example\n';
    expect(run([leading])).toEqual({ output: '    example\n', stripped: true });
    expect(run(byChar(leading))).toEqual({
      output: '    example\n',
      stripped: true,
    });

    const paraGap =
      'Para one.\n\n<task-notification>\n<status>completed</status>\n</task-notification>\nPara two.';
    expect(run([paraGap])).toEqual({
      output: 'Para one.\n\nPara two.',
      stripped: true,
    });
  });

  it('handles CRLF splits and case-insensitive closing tags cleanly', () => {
    const chunks = [
      'The background check has finished.\r',
      '\n</status>\r\n<summary>Done.</summary>\r\n</TASK-NOTIFICATION>\r\n',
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

  it('preserves fenced code blocks, inline code spans, indented code blocks, and blockquotes', () => {
    const preserved = [
      '```xml\n<task-notification>\n<status>completed</status>\n</task-notification>\n```',
      '~~~xml\n</status>\n<summary>Done.</summary>\n</task-notification>\n~~~',
      'Literal `snippet\n<task-notification>\n<status>completed</status>\n</task-notification>\n` end.',
      // 4-space indented code blocks after any predecessor are preserved by construction
      'Heading\n=======\n    <task-notification>\n    <status>completed</status>\n    </task-notification>',
      '---\n    <task-notification>\n    <status>completed</status>\n    </task-notification>',
      '> quoted example:\n>     <task-notification>\n>     <status>completed</status>\n>     </task-notification>',
      // Benign HTML & unclosed tags
      '<details><summary>Title</summary></details> Use literal <analysis> tag.',
      'Before.\n<summary>Unclosed example</summary>',
    ];

    for (const sample of preserved) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }
  });

  it('strips leaks after closed inline code spans (including trailing backslash) and closed fences', () => {
    const leak =
      '\n<task-notification>\n<status>completed</status>\n</task-notification>';
    const cases = [
      'Use `foo\\` here.',
      'Use ``abc\\`` here.',
      'Use \\` here.',
      '```xml\n<task-notification>\n</task-notification>\n```\nAfter fence.',
    ];
    for (const prose of cases) {
      const text = prose + leak;
      expect(run([text])).toEqual({ output: prose, stripped: true });
      expect(run(byChar(text))).toEqual({ output: prose, stripped: true });
    }
  });

  it('strips an orphan tail after a closed literal example that mentions the opener', () => {
    const cases: Array<[string, string]> = [
      [
        'Use `<task-notification>` here.\n</status>\n<summary>Done.</summary>\n</task-notification>',
        'Use `<task-notification>` here.',
      ],
      [
        '```xml\n<task-notification>\n```\n</status>\n<summary>Done.</summary>\n</task-notification>',
        '```xml\n<task-notification>\n```\n',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(run([input])).toEqual({ output: expected, stripped: true });
      expect(run(byChar(input))).toEqual({ output: expected, stripped: true });
    }
  });

  it('preserves benign <summary> + prose before a later real leak', () => {
    const text =
      '<summary>Benign summary</summary>\nNormal prose line.\n' +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([text])).toEqual({
      output: '<summary>Benign summary</summary>\nNormal prose line.',
      stripped: true,
    });
  });

  it('fails open above the 48 KiB hold budget without disarming later detection and runs in linear time', () => {
    const oversized = 'Done.\n<summary>' + 'x'.repeat(49 * 1024) + '</summary>';
    const laterLeak =
      '\n<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([oversized])).toEqual({ output: oversized, stripped: false });
    expect(run([oversized + laterLeak])).toEqual({
      output: oversized,
      stripped: true,
    });

    const benignRows = Array.from(
      { length: 1200 },
      (_, i) => `<summary>Row ${i}</summary>\n`,
    ).join('');
    const start = performance.now();
    expect(run([benignRows])).toEqual({ output: benignRows, stripped: false });
    expect(performance.now() - start).toBeLessThan(200);

    // Plain prose takes the line-head path rather than the `<summary>` path, so
    // it needs its own scaling check: 8x the input must stay far under 8x the
    // time, which a per-line rebuild of the remaining queue would not.
    const proseLine = 'The quick brown fox jumps over the lazy dog.\n';
    const timeProse = (lines: number): number => {
      const text = proseLine.repeat(lines);
      const started = performance.now();
      expect(run([text])).toEqual({ output: text, stripped: false });
      return performance.now() - started;
    };
    const smallRun = Math.max(timeProse(1000), 5);
    expect(timeProse(8000) / smallRun).toBeLessThan(24);
  });

  it('strips role-prefixed task-notification envelopes on the same line or preceding line', () => {
    const samples = [
      // Exact #20807 reproduction (blank line + glued `user<task-notification>`)
      [
        'Still working.',
        '',
        'user<task-notification>',
        '<task-id>example</task-id>',
        '<kind>shell</kind>',
        '<status>completed</status>',
        '<summary>Example finished.</summary>',
        '</task-notification>',
      ].join('\n'),
      // Role prefix with space or colon
      'Still working.\nuser: <task-notification>\n<status>completed</status>\n</task-notification>',
      'Still working.\nassistant <task-notification>\n<status>completed</status>\n</task-notification>',
      // Cross-line ChatML role token (`user\n<task-notification>`)
      [
        'Still working.',
        '',
        'user',
        '<task-notification>',
        '<task-id>example</task-id>',
        '<status>completed</status>',
        '</task-notification>',
      ].join('\n'),
      // Single-line role-prefixed envelope
      'Still working.\nuser<task-notification><status>completed</status></task-notification>',
    ];

    for (const sample of samples) {
      expect(run([sample])).toEqual({
        output: 'Still working.',
        stripped: true,
      });
      expect(run(byChar(sample))).toEqual({
        output: 'Still working.',
        stripped: true,
      });
    }

    // Continuing prose after a stripped role-prefixed block preserves separation.
    const withAfter =
      'Still working.\n\nuser<task-notification>\n<status>completed</status>\n</task-notification>\nAll set.';
    expect(run([withAfter])).toEqual({
      output: 'Still working.\n\nAll set.',
      stripped: true,
    });
    expect(run(byChar(withAfter))).toEqual({
      output: 'Still working.\n\nAll set.',
      stripped: true,
    });

    // A real envelope never nests, so a line-start opener below a held one
    // shows the earlier mention was benign: the prose between them survives and
    // only the nested envelope is stripped.
    const nested =
      'Still working.\n\nuser<task-notification>\n<status>pending</status>\n' +
      'Intermediate prose.\nMore prose.\n' +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    const nestedKept =
      'Still working.\n\nuser<task-notification>\n<status>pending</status>\n' +
      'Intermediate prose.\nMore prose.';
    expect(run([nested])).toEqual({ output: nestedKept, stripped: true });
    expect(run(byChar(nested))).toEqual({ output: nestedKept, stripped: true });

    for (const prefix of ['user', 'Still working. Note ']) {
      const output =
        prefix +
        '<task-notification>\n<status>pending</status>\nIntermediate prose.';
      const input =
        output + '\n</status>\n<summary>Done.</summary>\n</task-notification>';
      expect(run([input])).toEqual({ output, stripped: true });
      expect(run(byChar(input))).toEqual({ output, stripped: true });
    }

    // Benign prose starting with role words is preserved verbatim.
    const benign = [
      'Still working.\n\nuser clicked submit.',
      'Still working.\n\nuser\nclicked submit.',
      'Still working.\n\nuser\n',
      'Still working.\n\nuser<task-notification>\n<status>pending</status>',
    ];
    for (const sample of benign) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }
  });

  it('strips mid-line <task-notification> openers after prose without leaving a dangling opener', () => {
    // Whitespace ahead of a mid-line opener stays emitted: holding it back to
    // retract it on a strip would re-chunk every delta ending in a space.
    const cases: Array<[string, string]> = [
      [
        'Done.\n<task-notification>\nSome prose\n<status>completed</status>\n</task-notification>',
        'Done.',
      ],
      [
        'Done. <task-notification>\n<status>completed</status>\n</task-notification>',
        'Done. ',
      ],
      [
        'Done.<task-notification>\n<status>completed</status>\n</task-notification>',
        'Done.',
      ],
      [
        'Done. <task-notification>\n<status>completed</status>\n</task-notification>\nNext step.',
        'Done. \nNext step.',
      ],
      [
        'Updated `app.ts` <task-notification>\n<status>completed</status>\n</task-notification>',
        'Updated `app.ts` ',
      ],
      // A child tag on the first body line confirms a real envelope, so prose
      // further down (a goalCheckin body, a multi-line <result>) strips too.
      [
        'Done. <task-notification>\n<summary>Goal check-in</summary>\n' +
          'Progress prose inside envelope.\n</task-notification>',
        'Done. ',
      ],
      [
        'Done. <task-notification>\n<task-id>1</task-id>\n<result>\n' +
          'line one\nline two\n</result>\n</task-notification>',
        'Done. ',
      ],
      // A child tag on the opener's own line confirms the leak just as well,
      // whether the opener is glued to prose or starts its line.
      [
        'Done. <task-notification><result>\nline one\n</result>\n</task-notification>',
        'Done. ',
      ],
      [
        'Done.\n<task-notification><result>\nline one\n</result>\n</task-notification>',
        'Done.',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(run([input])).toEqual({ output: expected, stripped: true });
      expect(run(byChar(input))).toEqual({ output: expected, stripped: true });
    }

    // Inline prose mentioning both tags on one line with trailing text, escaped `<`, or inline code stays intact.
    const preserved = [
      'Use <task-notification> and </task-notification> to report task completion.',
      // The same mention with its closer ending the line is still prose.
      'Use <task-notification> and </task-notification>',
      'Use <task-notification> and </task-notification>\nTrailing prose.',
      'Use \\<task-notification>\n<status>completed</status>\n</task-notification>',
      'Use `<task-notification>\n<status>completed</status>\n</task-notification>` here.',
      '> <task-notification>\n<status>completed</status>\n</task-notification>',
      // A mention whose body never opens with a child tag keeps its prose, even
      // when a stray closer follows on the next line.
      'See <task-notification>\nNormal prose.\n</task-notification>',
      'user: <task-notification>\nNormal prose.\n</task-notification>',
      // Body confirmation and the closing decision follow one rule, so prose
      // sharing the closer's line survives too.
      'See <task-notification>\nNormal prose.</task-notification>',
      '<task-notification>\nNormal prose.</task-notification>',
    ];
    for (const sample of preserved) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }

    // Benign mid-line mentions before a later real leak do not swallow intermediate prose.
    const mentionThenLeak = [
      'Use <task-notification> to explain notifications.\nNormal paragraph.',
      'Use <task-notification><status>completed</status></task-notification> in prose.\nNormal paragraph.',
      // The same mention ending its line, inside a list item, or behind a role
      // prefix: the prose below must survive the later real leak.
      'See <task-notification>\nNormal prose.',
      '- See <task-notification>\n- Normal prose.',
      'user: <task-notification> is a template tag.\nNormal prose.',
      // The role-prefixed mention ends its own line, so only the next line
      // shows it was never an envelope; that prose must survive too.
      'user: <task-notification>\nNormal prose.',
      'user\n<task-notification>\nNormal prose.',
    ];
    const realTail =
      '\n<task-notification>\n<status>completed</status>\n</task-notification>';
    for (const prose of mentionThenLeak) {
      expect(run([prose + realTail])).toEqual({
        output: prose,
        stripped: true,
      });
      expect(run(byChar(prose + realTail))).toEqual({
        output: prose,
        stripped: true,
      });
    }
  });

  it('releases a chunk that ends in whitespace instead of holding it for the next delta', () => {
    // Consumers forward each `accept` return as one streamed delta verbatim, so
    // withholding a trailing space re-chunks ordinary prose mid-stream.
    const filter = new TaskNotificationLeakFilter();
    expect(filter.accept('Answer ')).toBe('Answer ');
    expect(filter.hasPending).toBe(false);
    expect(filter.accept('1')).toBe('1');
    expect(filter.finish()).toBe('');
  });

  it('treats a whitespace-only line as a blank line in every framing', () => {
    const leak =
      'user<task-notification>\n<status>completed</status>\n</task-notification>';
    for (const gap of ['Done.\n    \n', 'Done.\n\t\n', 'Done.\n \n']) {
      const sample = gap + leak;
      for (const size of [1, 2, 3, 5, 8]) {
        const chunks: string[] = [];
        for (let i = 0; i < sample.length; i += size) {
          chunks.push(sample.slice(i, i + size));
        }
        expect(run(chunks)).toEqual({ output: 'Done.', stripped: true });
      }
    }
  });

  it('preserves notification-shaped examples inside CommonMark raw HTML blocks and resumes stripping afterward', () => {
    const htmlBlocks = [
      'Example HTML:\n<pre>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</pre>\nDone.',
      'Example:\n<!--\n<task-notification>\n<status>completed</status>\n</task-notification>\n-->\nDone.',
      'Example:\n<script>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</script>\nDone.',
      'Example:\n<textarea>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</textarea>\nDone.',
      'Example:\n<div>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</div>\n\nDone.',
      '<div data-x="/>">\n<task-notification>\n<status>ok</status>\n</task-notification>\n</div>',
      '<div>\n<a title="</div>">\n<task-notification>\n<status>ok</status>\n</task-notification>\n</div>',
      // `</picture>` does not close `<p>`, so the block stays open and the
      // example inside it survives.
      'Example:\n<p><picture></picture>\n<task-notification>\n<status>completed</status>\n</task-notification>\n\nDone.',
    ];
    for (const sample of htmlBlocks) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }

    // After the HTML block closes, a real leaked notification is still stripped.
    const afterPre =
      'Example HTML:\n<pre>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</pre>\nDone.';
    const withRealLeak =
      afterPre +
      '\n<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([withRealLeak])).toEqual({ output: afterPre, stripped: true });
    expect(run(byChar(withRealLeak))).toEqual({
      output: afterPre,
      stripped: true,
    });

    // A closed element leaves nothing open, so it must not shield a leaked
    // envelope on the following line — whether it closes on its own line, on a
    // later one, or never needs a close tag at all, and including when the
    // close tag sits past MAX_LINE_PREFIX.
    const closedLineTail =
      '\n<task-notification>\n<status>completed</status>\n</task-notification>';
    for (const closedLine of [
      '<div>Done.</div>',
      '<p>Here.</p>',
      '<details><summary>x</summary></details>',
      `<div>${'x'.repeat(400)}</div>`,
      '<div>\nExample.\n</div>',
      '<div>\nExample.\n</DIV>',
      '<custom-tag>\nExample.\n</custom-tag>',
      '</div>',
      '<div/>',
      '<hr>',
    ]) {
      expect(run([closedLine + closedLineTail])).toEqual({
        output: closedLine,
        stripped: true,
      });
      expect(run(byChar(closedLine + closedLineTail))).toEqual({
        output: closedLine,
        stripped: true,
      });
    }
  });
});

describe('TaskNotificationPartFilter', () => {
  it('strips role-prefixed #20807 reproduction cleanly through filterParts', () => {
    const text = [
      'Still working.',
      '',
      'user<task-notification>',
      '<task-id>example</task-id>',
      '<kind>shell</kind>',
      '<status>completed</status>',
      '<summary>Example finished.</summary>',
      '</task-notification>',
    ].join('\n');
    const partFilter = new TaskNotificationPartFilter();
    const { parts } = partFilter.filterParts([{ text }], true);
    const output = [...parts, ...partFilter.flushParts()]
      .map((p) => p.text ?? '')
      .join('');
    expect(output).toBe('Still working.');
    expect(partFilter.stripped).toBe(true);
  });

  it('preserves empty thoughtSignature parts and does not duplicate signatures across flush', () => {
    const partFilter = new TaskNotificationPartFilter();
    const res1 = partFilter.filterParts(
      [{ text: 'reply' }, { text: '', thoughtSignature: 'sig-empty' }],
      true,
    );
    expect(res1.parts).toEqual([
      { text: 'reply' },
      { text: '', thoughtSignature: 'sig-empty' },
    ]);

    const partFilter2 = new TaskNotificationPartFilter();
    const res2 = partFilter2.filterParts(
      [{ text: 'Hello\n', thoughtSignature: 'sig-once' }],
      true,
    );
    const sigCount = res2.parts.filter(
      (p) => p.thoughtSignature === 'sig-once',
    ).length;
    expect(sigCount).toBe(1);
    expect(res2.parts.map((p) => p.text ?? '').join('')).toBe('Hello\n');
  });
});
