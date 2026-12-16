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

    // A backslash-escaped backtick is a literal character rather than an
    // inline-code delimiter, so it must not disable candidate detection.
    const escapedBacktick =
      'Use \\` here.\n' +
      '</status>\n<summary>Example task completed.</summary>\n' +
      '</task-notification>';
    expect(run([escapedBacktick])).toEqual({
      output: 'Use \\` here.',
      stripped: true,
    });
    expect(run(byChar(escapedBacktick))).toEqual({
      output: 'Use \\` here.',
      stripped: true,
    });

    // The escape must not swallow a genuine delimiter: a code span holding a
    // literal backslash still closes, so the tail after it is still a leak.
    const backslashInsideSpan =
      'Use `\\` here.\n' +
      '</status>\n<summary>Example task completed.</summary>\n' +
      '</task-notification>';
    expect(run(byChar(backslashInsideSpan))).toEqual({
      output: 'Use `\\` here.',
      stripped: true,
    });

    // A trailing backslash inside an open inline code span (e.g. a Windows
    // path) is literal in CommonMark and must not escape the closing backtick.
    const trailingBackslashCases = [
      {
        prose: 'Saved to `C:\\tmp\\` now.',
        leak: '\n<task-notification>\n<status>completed</status>\n<summary>Done.</summary>\n</task-notification>',
      },
      {
        prose: 'Use `abc\\` here.',
        leak: '\n</status>\n<summary>Done.</summary>\n</task-notification>',
      },
      {
        prose: 'Use ``abc\\`` here.',
        leak: '\n<task-notification>\n<status>completed</status>\n</task-notification>',
      },
      {
        prose: 'Use `line1\nline2\\` here.',
        leak: '\n<task-notification>\n<status>completed</status>\n</task-notification>',
      },
    ];
    for (const { prose, leak } of trailingBackslashCases) {
      const text = prose + leak;
      expect(run([text])).toEqual({ output: prose, stripped: true });
      expect(run(byChar(text))).toEqual({ output: prose, stripped: true });
    }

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

    // CommonMark also allows an indented code block to follow an ATX heading,
    // which is not a paragraph and so does not absorb the indented line.
    const afterHeading =
      '# Example\n' +
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    </task-notification>';
    expect(run([afterHeading])).toEqual({
      output: afterHeading,
      stripped: false,
    });
    expect(run(byChar(afterHeading))).toEqual({
      output: afterHeading,
      stripped: false,
    });

    // The heading exception is scoped to indented code only: an envelope at
    // column 0 after a heading is still a leak.
    const unindentedAfterHeading =
      '# Example\n<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([unindentedAfterHeading])).toEqual({
      output: '# Example',
      stripped: true,
    });
    expect(run(byChar(unindentedAfterHeading))).toEqual({
      output: '# Example',
      stripped: true,
    });

    // A closed fence likewise leaves no open paragraph to absorb an indented
    // line, so an indented code block may follow it immediately.
    const indentedAfterClosedFence =
      '~~~txt\nok\n~~~\n' +
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    </task-notification>';
    expect(run([indentedAfterClosedFence])).toEqual({
      output: indentedAfterClosedFence,
      stripped: false,
    });
    expect(run(byChar(indentedAfterClosedFence))).toEqual({
      output: indentedAfterClosedFence,
      stripped: false,
    });

    // CommonMark allows an indented code block after any non-paragraph block:
    // Setext headings, thematic breaks, closed HTML blocks (types 1-5), link
    // reference definitions, and blockquotes ending in a non-paragraph block.
    const indentedXml =
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    </task-notification>';
    const nonParagraphPredecessors = [
      'Example\n=======',
      'Example\n-------',
      'Example\n=',
      'Example\n-',
      '---',
      '***',
      '___',
      '- - -',
      'Para\n***',
      '<!-- note -->',
      '<!--\nnote\n-->',
      '<script>alert(1)</script>',
      '<script>\nconst x = 1;\n</script>',
      '<?php echo 1; ?>',
      '<!DOCTYPE html>',
      '<![CDATA[ok]]>',
      '[x]: /y',
      'Intro\n\n[x]: /y "title"',
      '[x]:\n  /y',
      '[x]: /u\n  "t"',
      '[x]:\n  /u\n  "t"',
      '> # heading',
      '> ```\n> x\n> ```',
      '> ~~~\n> x\n> ~~~',
      '> [x]: /y',
      '> [x]:\n> /y',
      '> <!--\n> x\n> -->',
      '> <script>\n> x\n> </script>',
      '> <pre>',
      '> </code>',
      '> <!DOCTYPE unterminated',
    ];
    for (const prefix of nonParagraphPredecessors) {
      const codeSample = `${prefix}\n${indentedXml}`;
      expect(run([codeSample])).toEqual({
        output: codeSample,
        stripped: false,
      });
      expect(run(byChar(codeSample))).toEqual({
        output: codeSample,
        stripped: false,
      });

      // Column-0 leaks after the same non-paragraph blocks are still stripped.
      const unindentedLeak =
        `${prefix}\n` +
        '<task-notification>\n<status>completed</status>\n</task-notification>';
      expect(run([unindentedLeak])).toEqual({
        output: prefix,
        stripped: true,
      });
      expect(run(byChar(unindentedLeak))).toEqual({
        output: prefix,
        stripped: true,
      });
    }

    // A blockquote ending with an unclosed fence closes both containers at
    // the next non-quoted line, so the following indented line is code.
    const unclosedBlockquoteFence = `> \`\`\`\n> x\n${indentedXml}`;
    expect(run([unclosedBlockquoteFence])).toEqual({
      output: unclosedBlockquoteFence,
      stripped: false,
    });
    expect(run(byChar(unclosedBlockquoteFence))).toEqual({
      output: unclosedBlockquoteFence,
      stripped: false,
    });

    // Non-paragraph blocks nested inside list items allow indented code at
    // the item's content indentation.
    const listIndentedXml = indentedXml
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n');
    const listContainerPredecessors = [
      '- ```\n  x\n  ```',
      '- ~~~\n  x\n  ~~~',
      '- <pre>\n  x\n  </pre>',
      '> - ```\n>   x\n>   ```',
      '> > ```\n> > x\n> > ```',
    ];
    for (const prefix of listContainerPredecessors) {
      const codeSample = `${prefix}\n${listIndentedXml}`;
      expect(run([codeSample])).toEqual({
        output: codeSample,
        stripped: false,
      });
      expect(run(byChar(codeSample))).toEqual({
        output: codeSample,
        stripped: false,
      });
    }

    // A fence line indented into a paragraph continuation is literal text,
    // not a fence that suppresses stripping of later lines.
    const indentedFenceInParagraph =
      'a\n    ```\n    x\n    ```\n' +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([indentedFenceInParagraph])).toEqual({
      output: 'a\n    ```\n    x\n    ```',
      stripped: true,
    });
    expect(run(byChar(indentedFenceInParagraph))).toEqual({
      output: 'a\n    ```\n    x\n    ```',
      stripped: true,
    });

    // Paragraph predecessors cannot be interrupted by an indented code block,
    // so indented XML after them is still stripped.
    const paragraphPredecessors = [
      '#hashtag',
      '####### not a heading',
      'Intro\n\n=======',
      'Intro\n\n--',
      'Intro\n[x]: /y',
      '[Note]: see below',
      '> quoted paragraph',
    ];
    for (const prefix of paragraphPredecessors) {
      const leakSample = `${prefix}\n${indentedXml}`;
      expect(run([leakSample])).toEqual({
        output: prefix,
        stripped: true,
      });
      expect(run(byChar(leakSample))).toEqual({
        output: prefix,
        stripped: true,
      });
    }
  });

  it('matches closing tags case-insensitively without shifting offsets', () => {
    const upperCase =
      'Done.\n' +
      '<task-notification>\n<SUMMARY>Mixed</SUMMARY>\n</TASK-NOTIFICATION>';
    expect(run([upperCase])).toEqual({ output: 'Done.', stripped: true });
    expect(run(byChar(upperCase))).toEqual({
      output: 'Done.',
      stripped: true,
    });

    // 'İ'.toLowerCase() is two code units, so offsets taken from a lowercased
    // copy of the body would not line up with the original.
    const expanding =
      'Done.\n<task-notification>\n<summary>İ</summary>\n</task-notification>';
    expect(run([expanding])).toEqual({ output: 'Done.', stripped: true });
    expect(run(byChar(expanding))).toEqual({
      output: 'Done.',
      stripped: true,
    });

    const expandingTail =
      'Done.\n</summary>\n<task-id>İ</task-id>\n</task-notification>';
    expect(run([expandingTail])).toEqual({ output: 'Done.', stripped: true });
    expect(run(byChar(expandingTail))).toEqual({
      output: 'Done.',
      stripped: true,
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

  it('handles repeated candidate-tag lines under the hold budget in linear time', () => {
    const summaryLines = Array.from(
      { length: 700 },
      (_, i) => `<summary>Row ${i}</summary>\n`,
    );
    const whole = summaryLines.join('');

    const startWhole = performance.now();
    expect(run([whole])).toEqual({ output: whole, stripped: false });
    const wholeMs = performance.now() - startWhole;

    const startLineByLine = performance.now();
    expect(run(summaryLines)).toEqual({ output: whole, stripped: false });
    const lineByLineMs = performance.now() - startLineByLine;

    const detailsList = ['<details>\n', ...summaryLines, '</details>'];
    const startDetails = performance.now();
    expect(run(detailsList)).toEqual({
      output: detailsList.join(''),
      stripped: false,
    });
    const detailsMs = performance.now() - startDetails;

    // Previously 700 lines took >8 seconds (cubic). Linear execution stays
    // well below 500 ms even on slow CI runners.
    expect(wholeMs).toBeLessThan(500);
    expect(lineByLineMs).toBeLessThan(500);
    expect(detailsMs).toBeLessThan(500);

    // Repeated benign `<summary>` lines (closed or unclosed) followed by a
    // genuine leaked envelope must still preserve the prose and strip the leak.
    const closedPlusLeak =
      summaryLines.slice(0, 300).join('') +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    const expectedClosed = summaryLines.slice(0, 300).join('').slice(0, -1);
    const startClosedLeak = performance.now();
    expect(run([closedPlusLeak])).toEqual({
      output: expectedClosed,
      stripped: true,
    });
    expect(performance.now() - startClosedLeak).toBeLessThan(500);

    const unclosedLines = Array.from(
      { length: 300 },
      (_, i) => `<summary>Unclosed row ${i}\n`,
    );
    const unclosedPlusLeak =
      unclosedLines.join('') +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    const expectedUnclosed = unclosedLines.join('').slice(0, -1);
    const startUnclosedLeak = performance.now();
    expect(run([unclosedPlusLeak])).toEqual({
      output: expectedUnclosed,
      stripped: true,
    });
    expect(performance.now() - startUnclosedLeak).toBeLessThan(500);
  });

  it('preserves raw HTML blocks, blank-line boundaries, post-strip indented code, and mid-line openers', () => {
    const rawHtmlSamples = [
      'Example HTML:\n<pre>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</pre>\nDone.',
      'Example HTML:\n<!--\n<task-notification>\n<status>completed</status>\n</task-notification>\n-->\nDone.',
      'Example HTML:\n<script>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</script>\nDone.',
      'Example HTML:\n<details>\n<task-notification>\n<status>completed</status>\n</task-notification>\n</details>\nDone.',
    ];
    for (const sample of rawHtmlSamples) {
      expect(run([sample])).toEqual({ output: sample, stripped: false });
      expect(run(byChar(sample))).toEqual({ output: sample, stripped: false });
    }

    const blankLineBoundary =
      'Use these tags:\n<summary>Example</summary>\n\n</task-notification>\nAfter.';
    expect(run([blankLineBoundary])).toEqual({
      output: blankLineBoundary,
      stripped: false,
    });
    expect(run(byChar(blankLineBoundary))).toEqual({
      output: blankLineBoundary,
      stripped: false,
    });

    const indentedExample =
      '    <task-notification>\n    <status>completed</status>\n    </task-notification>';
    const headingThenLeakThenIndented =
      '# Example\n<task-notification>\n<status>completed</status>\n</task-notification>\n' +
      indentedExample;
    expect(run([headingThenLeakThenIndented])).toEqual({
      output: `# Example\n${indentedExample}`,
      stripped: true,
    });
    expect(run(byChar(headingThenLeakThenIndented))).toEqual({
      output: `# Example\n${indentedExample}`,
      stripped: true,
    });

    const closedFenceThenLeakThenIndented =
      '~~~txt\nok\n~~~\n<task-notification>\n<status>completed</status>\n</task-notification>\n' +
      indentedExample;
    expect(run([closedFenceThenLeakThenIndented])).toEqual({
      output: `~~~txt\nok\n~~~\n\n${indentedExample}`,
      stripped: true,
    });
    expect(run(byChar(closedFenceThenLeakThenIndented))).toEqual({
      output: `~~~txt\nok\n~~~\n\n${indentedExample}`,
      stripped: true,
    });

    for (const prefix of ['Done. ', '- ', '> ']) {
      const midLineOpener = `${prefix}<task-notification>\n<status>completed</status>\n</task-notification>`;
      expect(run([midLineOpener])).toEqual({
        output: midLineOpener,
        stripped: false,
      });
      expect(run(byChar(midLineOpener))).toEqual({
        output: midLineOpener,
        stripped: false,
      });
    }
  });

  it('strips producer child tags, goal check-in text, multi-line child values, and leaks after headings or benign oversized tags', () => {
    const producerEnvelope =
      'Prose.\n<task-notification>\n' +
      '<task-id>1</task-id>\n' +
      '<agent-id>a1</agent-id>\n' +
      '<session-link>qwen-session://x</session-link>\n' +
      '<daemon>d1</daemon>\n' +
      '<message>hello</message>\n' +
      '<teammate>t1</teammate>\n' +
      '<workspace>/tmp/ws</workspace>\n' +
      '<plan-approval-request request="r1" revision="1">\nstep 1\n</plan-approval-request>\n' +
      '<event>stdout line</event>\n' +
      '<status>\ncompleted\n</status>\n' +
      '</task-notification>';
    expect(run([producerEnvelope])).toEqual({
      output: 'Prose.',
      stripped: true,
    });
    expect(run(byChar(producerEnvelope))).toEqual({
      output: 'Prose.',
      stripped: true,
    });

    const goalCheckin =
      'Done.\n<task-notification>\n' +
      '<summary>Goal check-in: background work still running</summary>\n' +
      '<untrusted_objective>\nShip fix\n</untrusted_objective>\n' +
      'This goal is still active.\n' +
      '</task-notification>';
    expect(run([goalCheckin])).toEqual({ output: 'Done.', stripped: true });
    expect(run(byChar(goalCheckin))).toEqual({
      output: 'Done.',
      stripped: true,
    });

    const unmatchedHeadingTick =
      '# Use `code\n<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([unmatchedHeadingTick])).toEqual({
      output: '# Use `code',
      stripped: true,
    });
    expect(run(byChar(unmatchedHeadingTick))).toEqual({
      output: '# Use `code',
      stripped: true,
    });

    const benignOversizedPrefix = `Done.\n<summary>${'x'.repeat(17 * 1024)}</summary>`;
    const oversizedThenLeak =
      `${benignOversizedPrefix}\n` +
      '<task-notification>\n<status>completed</status>\n</task-notification>';
    expect(run([oversizedThenLeak])).toEqual({
      output: `${benignOversizedPrefix}\n`,
      stripped: true,
    });
    expect(
      run([
        oversizedThenLeak.slice(0, 17 * 1024),
        oversizedThenLeak.slice(17 * 1024),
      ]),
    ).toEqual({
      output: benignOversizedPrefix,
      stripped: true,
    });
  });

  it('preserves already-empty signed text parts in TaskNotificationPartFilter', () => {
    const partFilter = new TaskNotificationPartFilter();
    expect(
      partFilter.filterParts(
        [{ text: 'reply' }, { text: '', thoughtSignature: 'sig' }],
        true,
      ),
    ).toEqual({
      parts: [{ text: 'reply' }, { text: '', thoughtSignature: 'sig' }],
      suppressedChunk: false,
    });
  });
});
