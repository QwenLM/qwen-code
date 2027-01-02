/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { THOUGHT_SIGNATURE_ORIGIN_METADATA } from '../utils/thoughtUtils.js';
import { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';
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
      'Done.\n<signal>SIGTERM</signal>\n<completed-at>2026-12-28T00:00:00.000Z</completed-at>\n</task-notification>',
      'Done.\n<completed-at>2026-12-28T00:00:00.000Z</completed-at>\n</task-notification>',
      'Done.\n<note>Resume later.</note>\n</task-notification>',
      'Done.\n<worktree><worktreePath>/repo/.wt</worktreePath><worktreeBranch>feat/x</worktreeBranch></worktree>\n</task-notification>',
      'Done.\n<worktreePath>/repo/.wt</worktreePath>\n</task-notification>',
      'Done.\n<worktreeBranch>feat/x</worktreeBranch>\n</task-notification>',
      'Done.\n<sent-message session="550e8400-e29b-41d4-a716-446655440000" workspace="/home/alice/projects/qwen-code" task-id="660e8400-e29b-41d4-a716-446655440000" session-link="/s/550e8400">Check logs</sent-message>\n</task-notification>',
      'Done.\n<delivery-delay-ms>60000</delivery-delay-ms>\n<delivery-note>This result was queued.</delivery-note>\n</task-notification>',
      'Done.\n<delivery-note>This result was queued.</delivery-note>\n</task-notification>',
      'Done.\n<agent_count>3</agent_count></usage>\n</task-notification>',
      'Done.\n<agents_done>2</agents_done></usage>\n</task-notification>',
      'Done.\n<agents_error>1</agents_error></usage>\n</task-notification>',
      'Done.\n<agents_skipped>0</agents_skipped></usage>\n</task-notification>',
      'Done.\n<agents_empty_result>0</agents_empty_result></usage>\n</task-notification>',
    ];
    for (const sample of samples) {
      expect(run([sample])).toEqual({ output: 'Done.', stripped: true });
      expect(run(byChar(sample))).toEqual({ output: 'Done.', stripped: true });
    }
  });

  it('strips orphaned tails starting at every tag emitted by BackgroundShellRegistry', () => {
    const reg = new BackgroundShellRegistry();
    let emitted = '';
    reg.setNotificationCallback((_display, modelText) => {
      emitted = modelText;
    });
    reg.register({
      shellId: 'bg_emit0001',
      command: 'sleep 30',
      cwd: '/repo',
      status: 'running',
      startTime: 1_000,
      pid: 4242,
      outputPath: '/nonexistent/shell-bg_emit0001.output',
      abortController: new AbortController(),
    });
    reg.fail('bg_emit0001', 'terminated by signal SIGTERM', 2_000, {
      exitCode: 143,
      signal: 'SIGTERM',
    });
    const lines = emitted.split('\n');
    expect(lines[0]).toBe('<task-notification>');
    expect(lines.at(-1)).toBe('</task-notification>');
    for (let i = 1; i < lines.length - 1; i++) {
      const sample = `Done.\n${lines.slice(i).join('\n')}`;
      expect(run([sample]), `line ${i}: ${lines[i]}`).toEqual({
        output: 'Done.',
        stripped: true,
      });
    }
  });

  it('strips full envelopes from all in-tree notification producers across any framing', () => {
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
  });

  it('strips the echoed user role with the notification after a blank line', () => {
    const text =
      'Still working.\n\nuser<task-notification>\n<task-id>example</task-id>\n' +
      '<kind>shell</kind>\n<status>completed</status>\n' +
      '<summary>Example finished.</summary>\n</task-notification>';
    const expected = { output: 'Still working.\n', stripped: true };
    expect(run([text])).toEqual(expected);
    expect(run(byChar(text))).toEqual(expected);

    const uppercase = text.replace('user<', 'USER<');
    expect(run([uppercase])).toEqual(expected);
    expect(run(byChar(uppercase))).toEqual(expected);
  });

  it('strips a user-prefixed envelope whose body contains a code fence', () => {
    // Producers escape XML metacharacters but keep backticks and newlines, so
    // a fenced result, summary or output tail is ordinary envelope content.
    const bodies = [
      '<task-id>example</task-id>\n<result>Here is the code:\n' +
        '```ts\nconst x = 1;\n```\n</result>\n',
      '<task-id>example</task-id>\n<summary>Output:\n' +
        '~~~sh\nnpm test\n~~~\n</summary>\n',
      '<output-tail>log\n```txt\nline\n```\n</output-tail>\n',
    ];
    for (const body of bodies) {
      const text = `Still working.\n\nuser<task-notification>\n${body}</task-notification>`;
      const expected = { output: 'Still working.\n', stripped: true };
      expect(run([text])).toEqual(expected);
      expect(run(byChar(text))).toEqual(expected);
    }

    // Single-line envelope form: the fields share the opening line.
    const singleLine =
      'Done.\nuser<task-notification><task-id>sub-1</task-id>' +
      '<result>see:\n```ts\nconst y = 2;\n```\nend</result></task-notification>';
    expect(run([singleLine])).toEqual({ output: 'Done.', stripped: true });
    expect(run(byChar(singleLine))).toEqual({
      output: 'Done.',
      stripped: true,
    });
  });

  it('strips a user-prefixed envelope whose first field follows whitespace', () => {
    const text =
      'Done.\nuser<task-notification> <status>completed</status></task-notification>';
    const expected = { output: 'Done.', stripped: true };
    expect(run([text])).toEqual(expected);
    expect(run(byChar(text))).toEqual(expected);
  });

  it('preserves a prose mention and still strips a real envelope after it', () => {
    const text =
      'user<task-notification> is an opening tag.\n\nSome prose.\n' +
      'user<task-notification>\n<status>completed</status>\n</task-notification>';
    const expected = {
      output: 'user<task-notification> is an opening tag.\n\nSome prose.',
      stripped: true,
    };
    expect(run([text])).toEqual(expected);
    expect(run(byChar(text))).toEqual(expected);
  });

  it('preserves prose after a standalone role-prefixed opener before a later real envelope (#21274)', () => {
    const cases = [
      {
        text:
          'Still working.\n\nuser<task-notification>\n' +
          'Let me explain the fields.\n' +
          '<task-notification>\n<kind>shell</kind>\n' +
          '<status>completed</status>\n</task-notification>\nAll done.',
        output:
          'Still working.\n\nuser<task-notification>\n' +
          'Let me explain the fields.\nAll done.',
      },
      {
        text:
          'Still working.\n\nuser<task-notification>\n' +
          '<task-notification><status>completed</status></task-notification>\nAll done.',
        output: 'Still working.\n\nuser<task-notification>\nAll done.',
      },
      {
        text:
          'user<task-notification>\nLet me explain.\n' +
          '<status>completed</status>\n</task-notification>\nAll done.',
        output: 'user<task-notification>\nLet me explain.\nAll done.',
      },
    ];
    for (const { text, output } of cases) {
      expect(run([text])).toEqual({ output, stripped: true });
      expect(run(byChar(text))).toEqual({ output, stripped: true });
    }
  });

  it('streams prose live after a standalone role-prefixed opener without stalling until finish (#21274)', () => {
    const filter = new TaskNotificationLeakFilter();
    expect(filter.accept('user<task-notification>\n')).toBe('');
    expect(filter.accept('Let me explain the fields.\n')).toBe(
      'user<task-notification>\nLet me explain the fields.',
    );
    expect(filter.accept('More prose.')).toBe('\nMore prose.');
    expect(filter.finish()).toBe('');
    expect(filter.stripped).toBe(false);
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
      'user<task-notification> is an opening tag.',
      // A mention that quotes the closing tag, delivered with and without a
      // terminating newline.
      'user<task-notification> is closed by </task-notification>',
      'user<task-notification> is closed by </task-notification>\n',
      'user<task-notification is closed by </task-notification>\n',
      'user data\nuser',
      '```xml\nuser<task-notification>\n</task-notification>\n```',
      'user<task-notification> is an opening tag.\n\n```xml\n<task-notification>\n</task-notification>\n```',
      'user<task-notification>\n\n```xml\n</task-notification>\n```',
      'USER<task-notification> is an opening tag.\n\n```xml\n</task-notification>\n```',
      'user<task-notification>\n\n~~~xml\n</task-notification>\n~~~',
      // A fenced example whose body holds a line-head field is still a fence.
      'user<task-notification>\n\n```xml\n<status>completed</status>\n</task-notification>\n```\nTail.',
      'user<task-notification>\n\n~~~xml\n<status>completed</status>\n</task-notification>\n~~~\nTail.',
      // A mention keeps the prose between it and an unrelated closing tag.
      'user<task-notification> is an opening tag.\n\nSome prose here.\n</task-notification>\nTail.',
      'user<task-notification> is an opening tag.\n\n`inline\n</task-notification>\n` end.',
      'user<task-notification> is an opening tag.\n\n    indented\n</task-notification>\nTail.',
      // A standalone role-prefixed opener quoting a closing tag stays prose:
      // with no notification field it is not an envelope.
      'user<task-notification>\n\nExample below.\n\n    </task-notification>',
      'user<task-notification>\nSome prose\n</task-notification>\nTail.',
      // A field quoted as inline code is prose, not envelope structure.
      'user<task-notification> contains `<status>`.\n\n```xml\n<task-notification>\n<status>completed</status>\n</task-notification>\n```',
      'user<task-notification>\n\nSome prose `<status>` here.\n\n```xml\n</task-notification>\n```',
      // A `>` in prose is a comparison, not the opening tag's field separator.
      'user<task-notification> is prose > <status>\n\nand more.\n</task-notification>\nTail.',
      'user<task-notification> means <task-notification> <status>\nMore prose.\n</task-notification>\nTail.',
      'user<task-notification> A-><event> B.\nKeep this text.\n</task-notification>\nTail.',
      'user<task-notification>\n\nUse > <status> here.\n</task-notification>\nTail.',
      'user<task-notification>\n\nA >    <summary>B\n</task-notification>\nTail.',
      // Glued blockquotes and inline arrow prose are not envelope fields (#21274).
      'user<task-notification>\n\n><status>quoted</status>\n</task-notification>\nTail.',
      'USER<task-notification>\nA-><event> B.\nKeep this text.\n</task-notification>\nTail.',
      // Unterminated fence or angle-bracket lines at EOF flush cleanly.
      'user<task-notification>\n```xml',
      'user<task-notification>\n<foo',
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
  });
});

describe('TaskNotificationPartFilter', () => {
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
      [
        {
          text: 'Hello\n',
          thoughtSignature: 'sig-once',
          partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini' },
        },
      ],
      true,
    );
    const sigParts = res2.parts.filter(
      (p) => p.thoughtSignature === 'sig-once',
    );
    expect(sigParts).toHaveLength(1);
    expect(sigParts[0]?.partMetadata).toEqual({
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini',
    });
    const tailParts = res2.parts.filter(
      (p) => p.thoughtSignature === undefined,
    );
    expect(tailParts.length).toBeGreaterThan(0);
    for (const tail of tailParts) {
      expect(tail.partMetadata).toBeUndefined();
    }
    expect(res2.parts.map((p) => p.text ?? '').join('')).toBe('Hello\n');
  });
});
