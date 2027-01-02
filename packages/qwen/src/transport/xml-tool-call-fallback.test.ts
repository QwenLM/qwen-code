/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  containsXmlToolCalls,
  extractXmlToolCalls,
  recoverXmlToolCalls,
} from './xml-tool-call-fallback.js';

describe('xml-tool-call-fallback', () => {
  it('recovers <tool_call><function=...> blocks with XML entity decoding and preserved indentation', () => {
    const text = [
      '<tool_call>',
      '<function=Edit>',
      '<parameter=file_path>',
      'src/app.ts',
      '</parameter>',
      '<parameter=old_string>',
      '  if (a &lt; b &amp;&amp; c &gt; d) {',
      '</parameter>',
      '<parameter=new_string>',
      '  if (a &lt;= b &amp;&amp; c &gt;= d) {',
      '</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');

    expect(containsXmlToolCalls(text)).toBe(true);
    const result = recoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
    expect(result.toolCalls).toEqual([
      {
        name: 'Edit',
        args: {
          file_path: 'src/app.ts',
          old_string: '  if (a < b && c > d) {',
          new_string: '  if (a <= b && c >= d) {',
        },
      },
    ]);
  });

  it('recovers <invoke name="..."> blocks and parses structured JSON object/array params only', () => {
    const text = [
      '<function_calls>',
      '<invoke name="Bash">',
      '<parameter name="command">echo hi</parameter>',
      '<parameter name="port">8080</parameter>',
      '<parameter name="nullName">null</parameter>',
      '<parameter name="options">{"timeout": 5000, "tags": ["a", "b"]}</parameter>',
      '</invoke>',
      '</function_calls>',
    ].join('\n');

    const result = recoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
    expect(result.toolCalls).toEqual([
      {
        name: 'Bash',
        args: {
          command: 'echo hi',
          port: '8080',
          nullName: 'null',
          options: { timeout: 5000, tags: ['a', 'b'] },
        },
      },
    ]);
  });

  it('preserves short surrounding prose and strips empty wrappers from recovered calls', () => {
    const text = [
      'Checking repository status.',
      '<tool_call>',
      '<function=Bash>',
      '<parameter=command>git status</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');

    const result = recoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('Checking repository status.\n');
    expect(result.toolCalls).toEqual([
      { name: 'Bash', args: { command: 'git status' } },
    ]);
  });

  it('ignores XML tool call examples inside fenced code blocks, <example> wrappers, HTML comments, and indented code', () => {
    const fenced = [
      '```xml',
      '<tool_call>',
      '<function=Bash>',
      '<parameter=command>rm -rf /</parameter>',
      '</function>',
      '</tool_call>',
      '```',
    ].join('\n');
    expect(extractXmlToolCalls(fenced)).toEqual([]);
    expect(recoverXmlToolCalls(fenced).recovered).toBe(false);

    const example = [
      '<example>',
      '<function=Bash>',
      '<parameter=command>echo demo</parameter>',
      '</function>',
      '</example>',
    ].join('\n');
    expect(extractXmlToolCalls(example)).toEqual([]);

    const commented = [
      '<!--',
      '<function=Bash>',
      '<parameter=command>echo hidden</parameter>',
      '</function>',
      '-->',
    ].join('\n');
    expect(extractXmlToolCalls(commented)).toEqual([]);

    const indented = [
      'Format:',
      '',
      '    <function=Bash><parameter=command>echo indented</parameter></function>',
    ].join('\n');
    expect(extractXmlToolCalls(indented)).toEqual([]);
  });

  it('rejects recovery when prose exceeds 80% of the response or parameters are missing/duplicated', () => {
    const mostlyProse = `${'This is explanatory prose discussing tool syntax. '.repeat(20)}<function=Bash><parameter=command>ls</parameter></function>`;
    expect(recoverXmlToolCalls(mostlyProse)).toEqual({
      recovered: false,
      toolCalls: [],
      remainingText: mostlyProse,
    });

    const parameterless = '<tool_call><function=Bash></function></tool_call>';
    expect(extractXmlToolCalls(parameterless)).toEqual([]);

    const duplicateParam = [
      '<function=Bash>',
      '<parameter=command>ls</parameter>',
      '<parameter=command>pwd</parameter>',
      '</function>',
    ].join('\n');
    expect(extractXmlToolCalls(duplicateParam)).toEqual([]);
  });

  it('handles quoted nested tool-call markup inside a parameter value', () => {
    const text = [
      '<tool_call>',
      '<function=Write>',
      '<parameter=file_path>fixture.txt</parameter>',
      '<parameter=content>',
      '<function=Bash><parameter=command>echo nested</parameter></function>',
      '</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');

    const result = recoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.toolCalls).toEqual([
      {
        name: 'Write',
        args: {
          file_path: 'fixture.txt',
          content:
            '<function=Bash><parameter=command>echo nested</parameter></function>',
        },
      },
    ]);
  });

  it('recovers calls whose parameter values contain a bare closing tag', () => {
    const fnText =
      '<function=Write><parameter=file_path>d.md</parameter><parameter=content>a</function>b</parameter></function>';
    expect(extractXmlToolCalls(fnText)).toEqual([
      { name: 'Write', args: { file_path: 'd.md', content: 'a</function>b' } },
    ]);

    const invokeText =
      '<invoke name="Write"><parameter name="file_path">d.md</parameter><parameter name="content">a</invoke>b</parameter></invoke>';
    expect(extractXmlToolCalls(invokeText)).toEqual([
      { name: 'Write', args: { file_path: 'd.md', content: 'a</invoke>b' } },
    ]);
  });

  it('rejects malformed non-owned parameters that swallow a sibling parameter tag', () => {
    const malformed =
      '<function=Write><parameter=file_path>/repo/a.ts</parameter><parameter=content>line1\n<parameter=old_string>x</parameter></function>';
    expect(extractXmlToolCalls(malformed)).toEqual([]);
    expect(recoverXmlToolCalls(malformed).recovered).toBe(false);
  });

  it('strips CRLF delimiting newlines and decodes XML entities inside JSON objects without corrupting syntax', () => {
    const text =
      '<invoke name="Demo">\r\n<parameter name="content">\r\nhello\r\n</parameter>\r\n<parameter name="options">{"message": "say &quot;hi&quot;"}</parameter>\r\n</invoke>';
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'Demo',
        args: {
          content: 'hello',
          options: { message: 'say "hi"' },
        },
      },
    ]);
  });

  it('preserves JSON-looking string parameters when the declared tool schema types them as string', () => {
    const text = [
      '<function=Write>',
      '<parameter=file_path>pkg.json</parameter>',
      '<parameter=content>{"name":"x","version":"1.0.0"}</parameter>',
      '<parameter=options>{"pretty":true}</parameter>',
      '</function>',
    ].join('\n');
    const tools = [
      {
        name: 'Write',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            content: { type: 'string' },
            options: { type: 'object' },
          },
        },
      },
    ];
    expect(extractXmlToolCalls(text, { tools })).toEqual([
      {
        name: 'Write',
        args: {
          file_path: 'pkg.json',
          content: '{"name":"x","version":"1.0.0"}',
          options: { pretty: true },
        },
      },
    ]);
  });

  it('skips documented calls in blockquotes, mid-line comments, inline codespans, and post-heading indented code while keeping genuine calls', () => {
    const docSamples = [
      '> ```xml\n> <invoke name="Write"><parameter name="file_path">a</parameter></invoke>\n> ```',
      '> ~~~xml\n> <invoke name="Write"><parameter name="file_path">a</parameter></invoke>\n> ~~~',
      '>     <invoke name="Write"><parameter name="file_path">a</parameter></invoke>',
      '> <!-- <function=Bash><parameter=command>ls</parameter></function> -->',
      'Note <!-- <function=Bash><parameter=command>ls</parameter></function> --> end',
      'Use `<invoke name="Write"><parameter name="file_path">a</parameter></invoke>` here.',
      '# Heading\n    <function=Bash><parameter=command>ls</parameter></function>',
      '```\ncode\n```\n    <function=Bash><parameter=command>ls</parameter></function>',
    ];
    for (const sample of docSamples) {
      expect(extractXmlToolCalls(sample)).toEqual([]);
    }

    // Genuine call after an HTML comment that contains a literal fence line
    const commentWithFence = [
      '<!--',
      '```',
      '-->',
      '<function=Bash><parameter=command>ls</parameter></function>',
    ].join('\n');
    expect(extractXmlToolCalls(commentWithFence)).toEqual([
      { name: 'Bash', args: { command: 'ls' } },
    ]);

    // Genuine call on a nested list item continuation line
    const nestedList = [
      '- a',
      '  - b',
      '    <function=Bash><parameter=command>ls</parameter></function>',
    ].join('\n');
    expect(extractXmlToolCalls(nestedList)).toEqual([
      { name: 'Bash', args: { command: 'ls' } },
    ]);
  });

  it('does not let unterminated fences or <example> tags inside a truncated parameter veto a following genuine call', () => {
    const withFence =
      '<function=Write><parameter=content>before\n```\n<function=real><parameter=a>1</parameter></function>';
    expect(extractXmlToolCalls(withFence)).toEqual([
      { name: 'real', args: { a: '1' } },
    ]);

    const withExample =
      '<function=Write><parameter=content>before\n<example>\n<function=real><parameter=a>1</parameter></function>';
    expect(extractXmlToolCalls(withExample)).toEqual([
      { name: 'real', args: { a: '1' } },
    ]);
  });

  it('ignores inline-code and escaped <example> mentions even past the lexer length cap', () => {
    const pad = 'x'.repeat(10 * 1024);
    const inlineCodeOverCap = `${pad}\nUse \`<example>\` syntax:\n<function=Bash><parameter=command>ls</parameter></function>`;
    expect(extractXmlToolCalls(inlineCodeOverCap)).toEqual([
      { name: 'Bash', args: { command: 'ls' } },
    ]);

    const escapedOverCap = `${pad}\nWrite \\<example> literally:\n<function=Bash><parameter=command>ls</parameter></function>`;
    expect(extractXmlToolCalls(escapedOverCap)).toEqual([
      { name: 'Bash', args: { command: 'ls' } },
    ]);
  });

  it('strips nested emptied wrappers while preserving originally-empty wrappers', () => {
    const nested = [
      '<function_calls>',
      '<tool_call>',
      '<function=Bash><parameter=command>ls</parameter></function>',
      '</tool_call>',
      '</function_calls>',
    ].join('\n');
    const result = recoverXmlToolCalls(nested);
    expect(result.recovered).toBe(true);
    expect(result.remainingText.trim()).toBe('');

    const withOriginalEmpty =
      '<tool_call></tool_call>\n<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>';
    const mixed = recoverXmlToolCalls(withOriginalEmpty);
    expect(mixed.recovered).toBe(true);
    expect(mixed.remainingText).toBe('<tool_call></tool_call>\n');
  });

  it('recovers contiguous trailing wrapped <tool_call> blocks after long prose (>80%) while still rejecting mid-prose examples (#23842)', () => {
    const longProse = (
      'This turn already checked the existing status and concluded no further edits are required. ' +
      'All verification steps passed and the summary is ready to share with the user. ' +
      'Before finishing, cleaning up the temporary worktree created earlier in this session. ' +
      'Adding enough closing context so prose exceeds eighty percent of the entire assistant reply. '
    ).repeat(3);
    const trailingWrapped =
      longProse +
      '<tool_call>\n<function=ExitWorktree>\n<parameter=action>\nremove\n</parameter>\n</function>\n</tool_call>';
    expect(longProse.trim().length / trailingWrapped.length).toBeGreaterThan(
      0.8,
    );
    const recovered = recoverXmlToolCalls(trailingWrapped, {
      tools: [{ name: 'ExitWorktree' }],
    });
    expect(recovered).toEqual({
      recovered: true,
      toolCalls: [{ name: 'ExitWorktree', args: { action: 'remove' } }],
      remainingText: longProse,
    });

    const multipleTrailing =
      longProse +
      '\n<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>\n' +
      '<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>\n';
    expect(longProse.trim().length / multipleTrailing.length).toBeGreaterThan(
      0.8,
    );
    const multiResult = recoverXmlToolCalls(multipleTrailing);
    expect(multiResult.recovered).toBe(true);
    expect(multiResult.toolCalls).toEqual([
      { name: 'Read', args: { file_path: 'a.ts' } },
      { name: 'ExitWorktree', args: { action: 'remove' } },
    ]);

    const midProseWrapped =
      longProse +
      '\n<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>\n' +
      'That snippet illustrates the wrapper syntax.';
    expect(recoverXmlToolCalls(midProseWrapped).recovered).toBe(false);

    const interleavedWrapped =
      longProse +
      '\n<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>\n' +
      'Next example:\n' +
      '<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>';
    expect(recoverXmlToolCalls(interleavedWrapped).recovered).toBe(false);

    for (const prefix of ['> ', '>', '> > ']) {
      const quoted =
        longProse +
        `\n${prefix}<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>`;
      expect(recoverXmlToolCalls(quoted).recovered).toBe(false);
    }

    const lazyQuoted =
      longProse +
      '\n\n> Quoted example:\n' +
      '<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>';
    expect(recoverXmlToolCalls(lazyQuoted).recovered).toBe(false);

    const separateEarlierQuote =
      '> Earlier quoted context.\n\n' +
      longProse +
      '<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>';
    expect(recoverXmlToolCalls(separateEarlierQuote).recovered).toBe(true);

    const precedingBarePlusTrailingWrapped =
      longProse +
      '\n<function=Read><parameter=file_path>a.ts</parameter></function>\n' +
      '<tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>';
    expect(
      recoverXmlToolCalls(precedingBarePlusTrailingWrapped).recovered,
    ).toBe(false);

    // An originally empty wrapper must not absorb the removed range that
    // abuts it, or the containment guard reads the bare call as enclosed.
    const abuttingBareCall =
      '<tool_call></tool_call><function=Bash><parameter=command>ls</parameter></function>';
    const abuttingRecovered = recoverXmlToolCalls(abuttingBareCall);
    expect(abuttingRecovered.recovered).toBe(true);
    expect(abuttingRecovered.remainingText).toBe('<tool_call></tool_call>');

    const abuttingTrailingWrapped =
      longProse +
      '<tool_call></tool_call><function=Bash><parameter=command>ls</parameter></function><tool_call><function=ExitWorktree><parameter=action>remove</parameter></function></tool_call>';
    expect(
      longProse.trim().length / abuttingTrailingWrapped.length,
    ).toBeGreaterThan(0.8);
    expect(recoverXmlToolCalls(abuttingTrailingWrapped).recovered).toBe(false);
  });
});
