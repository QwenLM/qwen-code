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
});
