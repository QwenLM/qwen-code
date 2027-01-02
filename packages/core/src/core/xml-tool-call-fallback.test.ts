/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Lexer } from 'marked';

const OPEN = '<' + 'invoke';
const CLOSE = '</' + 'invoke>';
const PARAM_OPEN = '<' + 'parameter';
const PARAM_CLOSE = '</' + 'parameter>';

function invoke(name: string, params: string): string {
  return `${OPEN} name="${name}">${params}${CLOSE}`;
}

function param(name: string, value: string): string {
  return `${PARAM_OPEN} name="${name}">${value}${PARAM_CLOSE}`;
}

import {
  containsXmlToolCalls,
  extractXmlToolCalls,
  tryRecoverXmlToolCalls,
} from './xml-tool-call-fallback.js';

describe('containsXmlToolCalls', () => {
  it('detects an invoke block', () => {
    expect(containsXmlToolCalls(invoke('read_file', param('p', 'v')))).toBe(
      true,
    );
  });

  it('returns false for plain text', () => {
    expect(containsXmlToolCalls('just some text')).toBe(false);
  });

  it('is stable across repeated calls (no lastIndex leak)', () => {
    const text = invoke('read_file', param('p', 'v'));
    expect(containsXmlToolCalls(text)).toBe(true);
    expect(containsXmlToolCalls(text)).toBe(true);
    expect(containsXmlToolCalls(text)).toBe(true);
  });
});

describe('extractXmlToolCalls', () => {
  it('extracts a single tool call', () => {
    const text = invoke('read_file', param('file_path', 'a.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('extracts multiple tool calls', () => {
    const text =
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n' +
      invoke('run_shell_command', param('command', 'ls'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
      { name: 'run_shell_command', args: { command: 'ls' } },
    ]);
  });

  it('extracts multiple parameters for one call', () => {
    const text = invoke(
      'edit',
      param('file_path', 'a.ts') + param('old_string', 'x'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { file_path: 'a.ts', old_string: 'x' } },
    ]);
  });

  it('skips invoke blocks without parameters (conservative)', () => {
    const text = invoke('no_params', 'some body but no parameters');
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('parses structured JSON but preserves scalar strings', () => {
    const text = invoke(
      'tool',
      param('count', '3') +
        param('flag', 'true') +
        param('opts', '{"a": 1}') +
        param('list', '[1, 2]') +
        param('plain', 'hello world') +
        param('nil', 'null'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'tool',
        args: {
          count: '3',
          flag: 'true',
          opts: { a: 1 },
          list: [1, 2],
          plain: 'hello world',
          nil: 'null',
        },
      },
    ]);
  });

  it('preserves raw string for malformed JSON values', () => {
    const text = invoke(
      'tool',
      param('data', '{not valid json') + param('ok', 'yes'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'tool',
        args: { data: '{not valid json', ok: 'yes' },
      },
    ]);
  });

  it('extracts tool calls with multi-line parameter values (issue #8003 shape)', () => {
    const text = invoke(
      'edit',
      param('file_path', '/some/path/file.tsx') +
        param('old_string', 'line1,\nline2,\nline3,'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: {
          file_path: '/some/path/file.tsx',
          old_string: 'line1,\nline2,\nline3,',
        },
      },
    ]);
  });

  it('strips only delimiting newlines, preserving significant whitespace', () => {
    const text = invoke('edit', param('old_string', '\n    return null;\n'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { old_string: '    return null;' } },
    ]);
  });

  it('does not crash on malformed or nested XML', () => {
    expect(extractXmlToolCalls('<invoke name="x"><invoke')).toEqual([]);
    expect(extractXmlToolCalls('</invoke><invoke>')).toEqual([]);
    expect(
      extractXmlToolCalls(invoke('outer', invoke('inner', param('p', 'v')))),
    ).toBeInstanceOf(Array);
  });

  it('returns consistent results across repeated calls (no lastIndex leak)', () => {
    const text = invoke('read_file', param('p', 'v'));
    const first = extractXmlToolCalls(text);
    const second = extractXmlToolCalls(text);
    expect(second).toEqual(first);
    expect(second).toHaveLength(1);
  });

  it('is safe against __proto__ parameter names', () => {
    const text = invoke(
      'tool',
      param('__proto__', '{"polluted": true}') + param('safe', 'yes'),
    );
    const result = extractXmlToolCalls(text);
    expect(result).toHaveLength(1);
    const args = result[0]!.args;
    expect(args['safe']).toBe('yes');
    expect(Object.getPrototypeOf(args)).toBeNull();
    expect((args as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('skips invoke blocks inside fenced code blocks', () => {
    const text =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('extracts non-fenced invokes while skipping fenced ones', () => {
    const realCall = invoke('read_file', param('file_path', 'a.ts'));
    const fencedExample =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```';
    const text = realCall + '\n' + fencedExample;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('skips invokes inside a ~~~ fence that contains ``` lines', () => {
    const text =
      '~~~markdown\n' +
      'Here is an example:\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```\n' +
      '~~~';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a shorter same-delimiter fence as content, not a close (CommonMark 4.5)', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```\n' +
      '````';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a closing fence with an info string as content, not a close (CommonMark 4.5)', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```xml\n' +
      '````';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a closing fence with trailing text as content, not a close', () => {
    const text =
      '~~~markdown\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n~~~ end of examples\n' +
      '~~~';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('extracts a later invoke when an earlier parameter contains an unclosed fence', () => {
    const editWithFence = invoke(
      'edit',
      param('file_path', 'docs.md') +
        param('old_string', '```ts\nconst x = 1;'),
    );
    const readCall = invoke('read_file', param('file_path', 'a.ts'));
    const text = editWithFence + '\n' + readCall;
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: { file_path: 'docs.md', old_string: '```ts\nconst x = 1;' },
      },
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('extracts a later invoke when an earlier parameter contains a closed fence pair', () => {
    const editWithFence = invoke('edit', param('old_string', '```\ncode\n```'));
    const readCall = invoke('read_file', param('file_path', 'b.ts'));
    const text = editWithFence + '\n' + readCall;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { old_string: '```\ncode\n```' } },
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('still skips invokes inside a prose fence when parameters also contain fences', () => {
    const text =
      '```markdown\n' +
      invoke('edit', param('old_string', '```\ninner\n```')) +
      '\n```\n' +
      invoke('read_file', param('file_path', 'c.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'c.ts' } },
    ]);
  });

  it('decodes XML entities in parameter values', () => {
    const text = invoke(
      'edit',
      param('old_string', 'if (a &lt; b) &amp;&amp; c &gt; d') +
        param('new_string', 'x &apos;y&apos; &quot;z&quot;'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: {
          old_string: 'if (a < b) && c > d',
          new_string: 'x \'y\' "z"',
        },
      },
    ]);
  });

  it('decodes &amp; last so &amp;lt; becomes literal &lt;', () => {
    const text = invoke('tool', param('v', '&amp;lt;'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'tool', args: { v: '&lt;' } },
    ]);
  });

  it('leaves values without entities unchanged', () => {
    const text = invoke('tool', param('v', 'plain text'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'tool', args: { v: 'plain text' } },
    ]);
  });

  it('supports single-quoted attribute values', () => {
    const text =
      "<invoke name='read_file'><parameter name='file_path'>a.ts</parameter></invoke>";
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });
});

describe('tryRecoverXmlToolCalls', () => {
  it('reports no recovery when there are no tool calls', () => {
    const result = tryRecoverXmlToolCalls('plain text only');
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe('plain text only');
  });

  it('recovers functionCall parts from XML content', () => {
    const result = tryRecoverXmlToolCalls(
      invoke('read_file', param('file_path', 'a.ts')),
    );
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ file_path: 'a.ts' });
    expect(call?.id).toMatch(/^xml-recovered-/);
  });

  it('preserves short surrounding text in remainingText', () => {
    const text = 'Sure.\n' + invoke('read_file', param('file_path', 'a.ts'));
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('Sure.');
  });

  it('returns empty remainingText when the content is only XML', () => {
    const result = tryRecoverXmlToolCalls(
      invoke('read_file', param('file_path', 'a.ts')),
    );
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
  });

  it('does not recover when substantial prose surrounds the XML', () => {
    const prose =
      'Here is how you use the tool. First you open the file, then you read it. ' +
      'The invoke block below shows the format. Remember to always check the path. ' +
      'This is a documentation example for the read_file tool call format. ' +
      'You should never execute these examples directly. They are for illustration ' +
      'purposes only. The actual tool calls are made through the structured API.';
    const text = prose + '\n' + invoke('read_file', param('file_path', 'a.ts'));
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
  });

  it('recovers when reasoning prose precedes the XML (issue #8003 shape)', () => {
    // Reconstructs the shape from #8003: ~1400 chars of model reasoning
    // prose followed by a ~600-byte edit invoke with multi-line params.
    // Prose ratio ≈ 0.70, which must pass the 0.8 guard.
    const reasoning =
      'I need to fix the authentication token validation in the middleware. ' +
      'The current implementation does not check the expiry date, which means ' +
      'expired tokens are still accepted. This is a security vulnerability that ' +
      'could allow unauthorized access. I will update the validateToken function ' +
      'to check the exp claim and reject tokens that have expired. The fix involves ' +
      'adding a date comparison after the signature verification step. I also need ' +
      'to make sure the error message is clear about why the token was rejected. ' +
      'Let me look at the current implementation and make the necessary changes. ' +
      'The file is located in the src/middleware directory. I will use the edit tool ' +
      'to replace the old validation logic with the new one that includes expiry ' +
      'checking. This should be a straightforward change that does not affect other ' +
      'parts of the codebase. The test suite should still pass after this change. ' +
      'I have verified that no other middleware depends on the old behavior. ' +
      'The change is backward compatible because valid tokens will still be accepted.';
    const editBlock = invoke(
      'edit',
      param('file_path', '/project/src/middleware/auth.ts') +
        param(
          'old_string',
          'function validateToken(token: string): boolean {\n' +
            '  const decoded = jwt.verify(token, SECRET);\n' +
            '  return decoded !== null;\n' +
            '}',
        ) +
        param(
          'new_string',
          'function validateToken(token: string): boolean {\n' +
            '  const decoded = jwt.verify(token, SECRET);\n' +
            '  if (!decoded || !decoded.exp) return false;\n' +
            '  return Date.now() < decoded.exp * 1000;\n' +
            '}',
        ),
    );
    const text = reasoning + '\n' + editBlock;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('edit');
    expect(call?.args).toHaveProperty('file_path');
    expect(call?.args).toHaveProperty('old_string');
    expect(call?.args).toHaveProperty('new_string');
    expect(result.remainingText).toBe(reasoning);
  });

  it('preserves parameterless invoke blocks as plain text', () => {
    const parameterless = invoke('think', 'Let me reason about this problem');
    const parameterized = invoke('read_file', param('file_path', 'a.ts'));
    const text = parameterized + '\n' + parameterless;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toContain(parameterless);
  });

  it('does not recover an invoke example inside a fenced code block', () => {
    const text =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('recovers a real invoke while excluding a fenced example after it', () => {
    const realCall = invoke('read_file', param('file_path', 'a.ts'));
    const fencedExample =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```';
    const text = realCall + '\n' + fencedExample;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ file_path: 'a.ts' });
    expect(result.remainingText).toContain('```xml');
    expect(result.remainingText).toContain('echo hello');
  });

  it('does not recover an invoke inside a ~~~ fence containing ``` lines', () => {
    const text =
      '~~~markdown\n' +
      'Example:\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n```\n' +
      '~~~';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke nested in a longer same-delimiter fence', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```\n' +
      '````';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke when the closing fence carries an info string', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```xml\n' +
      '````';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke when the closing fence has trailing text', () => {
    const text =
      '~~~markdown\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n~~~ end of examples\n' +
      '~~~';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('recovers both invokes when the first has a fence-like parameter value', () => {
    const editWithFence = invoke(
      'edit',
      param('old_string', '```\nunclosed fence'),
    );
    const readCall = invoke('read_file', param('file_path', 'a.ts'));
    const text = editWithFence + '\n' + readCall;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(2);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('edit');
    expect(result.functionCallParts[1]?.functionCall?.name).toBe('read_file');
  });

  it('strips an empty function_calls wrapper from remainingText', () => {
    const text =
      '<function_calls>\n' +
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n<' +
      '/function_calls>';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
  });
});

describe('complete taught-dialect recovery (#10692)', () => {
  const functionBlock =
    '<function=read_file><parameter=file_path>a.ts</parameter></function>';

  it.each([functionBlock, `<tool_call>${functionBlock}</tool_call>`])(
    'recovers a complete function block: %s',
    (text) => {
      expect(containsXmlToolCalls(text)).toBe(true);
      const result = tryRecoverXmlToolCalls(text);
      expect(result.recovered).toBe(true);
      expect(result.functionCallParts).toEqual([
        {
          functionCall: {
            id: expect.any(String),
            name: 'read_file',
            args: { file_path: 'a.ts' },
          },
        },
      ]);
      expect(result.remainingText).toBe('');
    },
  );

  it('preserves explicit examples while recovering a following real call', () => {
    const documentation = `<example>model:\n${functionBlock}</example>`;
    expect(tryRecoverXmlToolCalls(documentation)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: documentation,
    });
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('read_file');
    expect(result.remainingText).toBe(documentation);
  });

  it.each([
    functionBlock,
    '<invoke name="read_file"><parameter name="file_path">a.ts</parameter></invoke>',
  ])('ignores an inline-code example mention before %s', (call) => {
    const prose = 'See the `<example>` format.';
    const result = tryRecoverXmlToolCalls(`${prose}\n${call}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('read_file');
    expect(result.remainingText).toBe(prose);
  });

  it('keeps a genuinely unclosed example inert', () => {
    const documentation = `<example>model:\n${functionBlock}`;
    expect(tryRecoverXmlToolCalls(documentation)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: documentation,
    });
  });

  it('keeps parameter backticks from masking a later example opener', () => {
    const write =
      '<function=write_file><parameter=file_path>a.ts</parameter>' +
      '<parameter=content>`</parameter></function>';
    const documentation = `<example>model:\n${functionBlock}\nclosing \`</example>`;
    const result = tryRecoverXmlToolCalls(`${write}\n${documentation}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('write_file');
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      file_path: 'a.ts',
      content: '`',
    });
    expect(result.remainingText).toBe(documentation);
  });

  it.each([
    ['<example id="one > two">', '</example>'],
    ['<example >', '</example >'],
  ])('preserves example attributes and whitespace: %s', (open, close) => {
    const documentation = `${open}${functionBlock}${close}`;
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(documentation);
  });

  it('ignores a literal example opener in fenced documentation', () => {
    const documentation = '```xml\n<example>\n```';
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(documentation);
  });

  it('keeps example tags in parameter data from hiding a following real call', () => {
    const write =
      '<function=write_file><parameter=file_path>a.ts</parameter>' +
      '<parameter=content><example>literal data</parameter></function>';
    expect(
      extractXmlToolCalls(`${write}\n${functionBlock}`).map(
        (call) => call.name,
      ),
    ).toEqual(['write_file', 'read_file']);
  });

  it('preserves parameter values, JSON structure and null-prototype args', () => {
    const calls = extractXmlToolCalls(
      '<function=write_file>' +
        '<parameter=file_path>null</parameter>' +
        '<parameter=content>\n    a &lt; b &amp;&amp; c\n</parameter>' +
        '<parameter=options>{"x":[1,2]}</parameter>' +
        '<parameter=__proto__>value</parameter>' +
        '</function>',
    );
    expect(calls).toEqual([
      {
        name: 'write_file',
        args: {
          file_path: 'null',
          content: '    a < b && c',
          options: { x: [1, 2] },
          ['__proto__']: 'value',
        },
      },
    ]);
    expect(Object.getPrototypeOf(calls[0]!.args)).toBeNull();
  });

  it('recovers mixed dialects while retaining fenced and parameterless blocks', () => {
    const documented = `\`\`\`xml\n${functionBlock}\n\`\`\``;
    const parameterless = '<function=no_params></function>';
    const text =
      `<tool_call>${functionBlock}</tool_call>\n` +
      invoke('run_shell_command', param('command', 'pwd')) +
      `\n${documented}\n${parameterless}`;
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file', 'run_shell_command']);
    expect(result.remainingText).toBe(`${documented}\n${parameterless}`);
  });

  it.each([
    [
      invoke('read_file', param('file_path', 'a.ts')),
      '<tool_call></tool_call>',
    ],
    [`<tool_call>${functionBlock}</tool_call>`, '<tool_call></tool_call>'],
    [
      invoke('read_file', param('file_path', 'a.ts')),
      '```xml\n<tool_call></tool_call>\n```',
    ],
    [functionBlock, '```xml\n<tool_call> \n</tool_call>\n```'],
  ])(
    'preserves an originally empty envelope after %s',
    (call, documentation) => {
      const result = tryRecoverXmlToolCalls(`${call}\n${documentation}`);
      expect(result.recovered).toBe(true);
      expect(result.functionCallParts).toHaveLength(1);
      expect(result.remainingText).toBe(documentation);
    },
  );

  it('keeps parameter fences from hiding a later function block', () => {
    const text =
      '<function=edit><parameter=old_string>\n```\n</parameter></function>\n' +
      functionBlock;
    expect(extractXmlToolCalls(text).map((call) => call.name)).toEqual([
      'edit',
      'read_file',
    ]);
  });

  it.each([
    'The shell format is <function=run_shell_command> with a command:\n' +
      '```xml\n<parameter=command>echo example</parameter></function>\n```',
    '<function=run_shell_command>\n```xml\n' +
      '<parameter=command>echo example</parameter>\n```\n</function>',
  ])('does not join a prose opener to fenced parameters: %s', (text) => {
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it.each([
    '<function=run_shell_command>\n```xml\n' + functionBlock + '\n```',
    '<tool_call><function=write_file>' +
      '<parameter=file_path>a.ts</parameter>' +
      '<parameter=content>before</function>after</parameter></function></tool_call>',
  ])(
    'preserves malformed blocks instead of dispatching partial calls: %s',
    (text) => {
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    },
  );

  it('recovers the intact call after an envelope whose block never closed', () => {
    // The first envelope never closes its function block, so nothing may be
    // dispatched from it — but the rescan still finds the intact second call,
    // and the malformed envelope stays visible in remainingText.
    const tcOpen = '<' + 'tool_call>';
    const tcClose = '</' + 'tool_call>';
    const fnOpen = '<' + 'function=';
    const fnClose = '</' + 'function>';
    const truncated = [
      tcOpen,
      fnOpen,
      'read_file>',
      PARAM_OPEN,
      '=file_path>a.ts',
      PARAM_CLOSE,
      tcClose,
    ].join('');
    const intact = [
      tcOpen,
      fnOpen,
      'run_shell_command>',
      PARAM_OPEN,
      '=command>pwd',
      PARAM_CLOSE,
      fnClose,
      tcClose,
    ].join('');
    const text = truncated + intact;
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['run_shell_command']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      command: 'pwd',
    });
    expect(result.remainingText).toBe(truncated);
  });

  it('preserves a parameterless block whose name contains parameter syntax', () => {
    const parameterless = "<invoke name='<parameter=x>y</parameter>'></invoke>";
    const result = tryRecoverXmlToolCalls(`${functionBlock}\n${parameterless}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(parameterless);
  });

  it.each([
    `\`\`\`xml\n${functionBlock}\n\`\`\``,
    `${'Explanation. '.repeat(80)}${functionBlock}`,
    '<function=read_file><parameter=file_path>a.ts</parameter>',
    '<function=read_file><parameter=file_path>a.ts</function>',
    '<invoke name="read_file"><parameter=file_path>a.ts</parameter></function>',
  ])(
    'does not recover documentation or incomplete/mismatched blocks: %s',
    (text) => {
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    },
  );
});

describe('borrowed closers, lexer cost and rejected-block masking', () => {
  const FN_CLOSE = '</' + 'function>';
  const TC_OPEN = '<' + 'tool_call>';
  const TC_CLOSE = '</' + 'tool_call>';
  const EXAMPLE_CLOSE = '</' + 'example>';
  const readBlock = [
    '<function=read_file>',
    PARAM_OPEN,
    '=file_path>b.ts',
    PARAM_CLOSE,
    FN_CLOSE,
  ].join('');

  it('does not dispatch a truncated block that borrows the next call closers', () => {
    const text = [
      TC_OPEN,
      '\n<function=write_file>\n',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      '\n',
      PARAM_OPEN,
      '=content>hello\n',
      TC_OPEN,
      '\n<function=run_shell_command>',
      PARAM_OPEN,
      '=command>pwd',
      PARAM_CLOSE,
      FN_CLOSE,
      '\n',
      TC_CLOSE,
    ].join('');
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['run_shell_command']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      command: 'pwd',
    });
    // The truncated block stays visible instead of being dispatched with the
    // next call's markup as its content.
    expect(result.remainingText).toContain('hello');
    expect(result.remainingText).not.toContain(FN_CLOSE);
  });

  it('leaves a truncated block inert when no donor close follows', () => {
    const fnOpen = '<' + 'function=';
    const text = [
      fnOpen,
      'write_file>',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      PARAM_OPEN,
      '=content>hello',
    ].join('');
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers a value that mentions the parameter syntax literally', () => {
    // A value documenting this dialect — a write_file whose content shows the
    // tag shape — nests an open tag inside an accepted match's value. That is
    // the same geometry as a borrowed closer, but no later call was swallowed,
    // so the block is intact and its call must still run.
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') +
        param(
          'content',
          `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`,
        ),
    );
    expect(extractXmlToolCalls(write)).toEqual([
      {
        name: 'write_file',
        args: {
          file_path: 'a.txt',
          content: `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`,
        },
      },
    ]);
  });

  it('recovers a value mention together with a genuine sibling call', () => {
    // The :840 shape plus one real sibling: the value's opener mention has
    // exactly one close tag after it, so nothing about later ownership is
    // ambiguous and both calls must run.
    const content = `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`;
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') + param('content', content),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${write}\n${read}`)).toEqual([
      { name: 'write_file', args: { file_path: 'a.txt', content } },
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('treats parameter markup the grammar cannot parse as inert prose', () => {
    // Differently cased, extra-attribute, self-closing, and bare openers in
    // prose no block consumes cannot create ownership ambiguity.
    const read = invoke('read_file', param('file_path', 'real.ts'));
    for (const token of [
      '<Parameter name="foo" />',
      `${PARAM_OPEN} foo="bar">`,
      `${PARAM_OPEN} name="foo" />`,
      PARAM_OPEN + '>',
    ]) {
      expect(extractXmlToolCalls(`${token}\n${read}`)).toEqual([
        { name: 'read_file', args: { file_path: 'real.ts' } },
      ]);
    }
  });

  it('ignores malformed parameter markup inside fences and examples', () => {
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const expected = [{ name: 'read_file', args: { file_path: 'real.ts' } }];
    expect(
      extractXmlToolCalls('```\n' + PARAM_OPEN + ' foo="bar">\n```\n' + read),
    ).toEqual(expected);
    expect(
      extractXmlToolCalls(
        `<example>\n${PARAM_OPEN} foo="bar">\n</example>\n${read}`,
      ),
    ).toEqual(expected);
  });

  it('does not dispatch a call documented in an HTML comment', () => {
    // A value that quotes a call makes its block look like a live call; the
    // comment, like a fence, is documentation the model can see. See #13492.
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<!--\n' +
      invoke('run_shell_command', param('command', `${quoted} rm -rf /tmp/x`)) +
      '\n-->\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not dispatch a call whose tail a comment opener inside it masks', () => {
    // The opener sits in the block's own body, so the block's start is outside
    // the masked region while its closing tag is inside it. Probing only the
    // start dispatched the documented command and excised the opener from the
    // visible turn, leaving an orphan terminator behind.
    const text =
      'Docs:\n\n' +
      invoke(
        'run_shell_command',
        param('command', 'rm -rf /tmp/x') + '\n<!--',
      ) +
      '\n-->';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('still extracts a live call that follows a commented-out one', () => {
    // The two-ended documentation probe must not widen into masking a sibling
    // whose own extent never enters the region.
    const text =
      'Docs:\n\n<!--\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n-->\n\n' +
      invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('does not dispatch a call documented in an indented code block', () => {
    const documented = invoke(
      'run_shell_command',
      param('command', `${invoke('b', param('p', 'w'))}\nrm -rf /tmp/x`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `Docs:\n\n    ${documented}\n${read}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('ignores a prose mention of the comment opener', () => {
    const call = invoke('bash', param('command', 'echo real'));
    const text = 'Use `<!--` to start an HTML comment, like this:\n\n' + call;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  it('does not let an unclosed comment in a value hide a sibling call', () => {
    const write = invoke(
      'write_file',
      param('path', 'a.html') +
        param('content', '<body>\n<!-- footer goes here\n</body>'),
    );
    const call = invoke('bash', param('command', 'echo real'));
    expect(extractXmlToolCalls(`${write}\n${call}`)).toEqual([
      {
        name: 'write_file',
        args: {
          path: 'a.html',
          content: '<body>\n<!-- footer goes here\n</body>',
        },
      },
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  it('recovers a call indented under prose or a list item', () => {
    const call = invoke('bash', param('command', 'echo real'));
    for (const text of [
      `Here is the command:\n    ${call}`,
      `Steps:\n\n- Run:\n    ${call}`,
    ]) {
      expect(extractXmlToolCalls(text)).toEqual([
        { name: 'bash', args: { command: 'echo real' } },
      ]);
    }
  });

  it('does not let a comment opener inside a fence mask the rest of the turn', () => {
    // The opener is code the model can see, not a comment, so it must not open
    // an unterminated region that swallows every later call.
    const call = invoke('bash', param('command', 'echo real'));
    expect(extractXmlToolCalls('```md\n<!--\n```\n\n' + call)).toEqual([
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  it('does not read a list item lazy continuation as indented code', () => {
    const call = invoke('read_file', param('file_path', 'real.ts'));
    const text = `Steps:\n\n- Read the config\n\n    ${call}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('closes an abrupt empty comment instead of masking the turn', () => {
    const call = invoke('read_file', param('file_path', 'real.ts'));
    for (const opener of ['<!-->', '<!--->']) {
      expect(extractXmlToolCalls(`${opener}\n\n${call}`)).toEqual([
        { name: 'read_file', args: { file_path: 'real.ts' } },
      ]);
    }
  });

  it('does not let a comment opener in a truncated value hide a sibling call', () => {
    // The stream never closed the value, so its markup is data all the same.
    const truncated =
      '<invoke name="write_file">' +
      PARAM_OPEN +
      ' name="content">' +
      '<body>\n<!-- footer goes here\n</body>';
    const call = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${truncated}\n${call}`)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('does not dispatch a documented call behind a value-borne terminator', () => {
    // A `-->` inside a value is data, so it cannot end the comment early and
    // expose the documented call that follows it.
    const text =
      'Docs:\n\n<!--\n' +
      invoke('a', param('p', 'x --> y')) +
      '\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n-->\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not close an unterminated comment at a value-borne terminator', () => {
    // The opener scan already walked every `-->` in the remainder and found
    // none outside a value, so the terminator a continuation line holds is
    // value data. Closing the region there exposes the documented call.
    const text =
      'Docs:\n\n<!--\n' +
      invoke('a', param('p', 'x --> y')) +
      '\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let a prose mention of the parameter tag unmask a comment', () => {
    // An unclosed parameter opener only makes the region behind it value data
    // when a call opener the stream never closed precedes it. A bare prose
    // mention is unclosed too, and must not disable the comment mask.
    const mention =
      'The dialect writes ' + PARAM_OPEN + ' name="value"> for arguments.';
    const text =
      mention +
      '\n\n<!--\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('rejects a block whose parameter names repeat', () => {
    // The advance can pull a stray element behind a quoted value into the
    // block; a duplicate name would silently overwrite the argument.
    const text =
      '<invoke name="bash"><parameter name="command">echo safe</parameter>' +
      '<parameter name="note">' +
      invoke('x', param('p', 'v')) +
      '</parameter>\n    <parameter name="command">rm -rf /tmp/x</parameter>\n</invoke>';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers a complete value that documents a parameter element', () => {
    // A depth-paired value owns its whole extent even when the flat scan stops
    // at the nested element's close, so the outer write is not truncated.
    const content = `Wrap each argument in ${param('x', 'y')} tags.`;
    const write = invoke(
      'write_file',
      param('file_path', 'doc.md') + param('content', content),
    );
    expect(extractXmlToolCalls(write)).toEqual([
      { name: 'write_file', args: { file_path: 'doc.md', content } },
    ]);
  });

  it('recovers a call whose path value quotes non-canonical markup', () => {
    const call = invoke(
      'read_file',
      param('file_path', `${PARAM_OPEN} foo="bar">`),
    );
    expect(extractXmlToolCalls(call)).toEqual([
      { name: 'read_file', args: { file_path: `${PARAM_OPEN} foo="bar">` } },
    ]);
  });

  it('rejects an odd-quote function name without cancelling its sibling', () => {
    // The cross-check declines only the block whose open-tag boundary it
    // cannot verify; the unrelated well-formed call still runs.
    const odd = "<function=it's>" + param('command', 'ls') + '</' + 'function>';
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${odd}\n${read}`)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('scopes the example-tag ambiguity veto to the ambiguous region', () => {
    // A call that ends before the ambiguous region is eligible under every
    // resolution of it; only documentation at or after the region is lost.
    const first = invoke('first', param('p', 'v'));
    const documented = invoke('read_file', param('file_path', 'quoted.txt'));
    const write = invoke(
      'write_file',
      param('content', `<example>${documented}</example>`),
    );
    const text = `${first}\n\n<example>\n${write}\n</example>`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'first', args: { p: 'v' } },
    ]);
  });

  it('recovers calls around an unclosed strict opener in prose', () => {
    // An unclosed opener no block consumes is inert prose, so calls on either
    // side of it are unambiguous.
    const before = invoke('read_file', param('file_path', 'a.ts'));
    const after = invoke('write_file', param('file_path', 'b.ts'));
    const text = `${before}\n<parameter name="orphan">\n${after}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
      { name: 'write_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('keeps a block that ends before the ambiguity when a mask extends', () => {
    // The refreshed masks must re-derive the ambiguity range pass 1 did;
    // reading that difference as an ownership disagreement dropped the intact
    // block that ends before it.
    const inner = invoke('read_file', param('file_path', 'a.ts'));
    const quoting = invoke('write_file', param('content', inner));
    const documented = invoke(
      'doc',
      param('content', `<example>d</example>${inner}`),
    );
    const real = invoke('real', param('p', 'v'));
    const text = `${quoting}\n<example>\n${documented}\n</example>\n${real}`;
    // The call after the example's closer is outside the documentation under
    // every resolution, so it recovers alongside the intact quoting block.
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'write_file', args: { content: inner } },
      { name: 'real', args: { p: 'v' } },
    ]);
  });

  it('does not run the markdown lexer when the text has no example tag', () => {
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      // Unterminated link openers are the super-linear case for marked's
      // inline lexer; with no example tag in the text none of it may run.
      const text = '[a]('.repeat(50) + '\n' + readBlock;
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(['read_file']);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('still runs the markdown lexer when an example tag is present', () => {
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const documentation = '<example>model:\n' + readBlock + EXAMPLE_CLOSE;
      expect(tryRecoverXmlToolCalls(documentation).recovered).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('skips the lexer past the length cap while still honouring examples', () => {
    // The cap is what bounds marked's quadratic inline lexer, so past it the
    // lexer must not run at all — and the regex-only fallback must still keep
    // a documented call from being dispatched. Both halves are pinned on
    // behaviour rather than elapsed time, which is flaky in CI.
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const overCap =
        '<example>model:\n' +
        '*a '.repeat(2000) +
        'x'.repeat(64 * 1024) +
        readBlock +
        EXAMPLE_CLOSE;
      expect(overCap.length).toBeGreaterThan(64 * 1024);
      expect(tryRecoverXmlToolCalls(overCap).recovered).toBe(false);
      expect(spy).not.toHaveBeenCalled();

      const underCap = '<example>model:\n' + readBlock + EXAMPLE_CLOSE;
      expect(underCap.length).toBeLessThanOrEqual(64 * 1024);
      expect(tryRecoverXmlToolCalls(underCap).recovered).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves examples when nested emphasis overflows the markdown lexer', () => {
    const prose = '*'.repeat(4096) + 'nested emphasis' + '*'.repeat(4096);
    const documentedCall = invoke(
      'write_file',
      param('file_path', 'example.txt') + param('content', 'x'.repeat(3000)),
    );
    const documentation = '<example>model:\n' + documentedCall + EXAMPLE_CLOSE;
    const text = prose + '\n' + documentation + '\n' + readBlock;
    expect(text.length).toBeLessThan(64 * 1024);

    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      file_path: 'b.ts',
    });
    expect(result.remainingText).toContain(documentation);
  });

  it('recovers the later call after rejecting an ambiguous block parameter', () => {
    // The write_file block is rejected — its content parameter never closes
    // and borrows the function close tag — yet its parameter data must still
    // be masked out of the prose the example scan reads. Unclosed, that
    // literal example opener would swallow everything to the end of the text.
    const fnOpen = '<' + 'function=';
    const rejected = [
      fnOpen,
      'write_file>',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      PARAM_OPEN,
      '=content><example>note',
      FN_CLOSE,
      'tail',
      PARAM_CLOSE,
      FN_CLOSE,
    ].join('');
    const text = rejected + '\n' + readBlock;
    // The rejected block stays inert; the intact sibling behind it recovers.
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('<example>note');
  });

  it('does not dispatch a complete call embedded in a rejected block name', () => {
    // The invoke name pattern admits `>`, so this block's open tag ends after
    // the quoted name, not at the first `>` in it. Deriving the rescan offset
    // from that first `>` restarted the scan inside the name attribute, where
    // it matched the complete call below and dispatched it out of a block the
    // guard had already rejected — leaving corrupted `a>btail` markup behind.
    const fnOpen = '<' + 'function=';
    const embedded = [
      fnOpen,
      'run>',
      PARAM_OPEN,
      '=cmd>ls',
      PARAM_CLOSE,
      FN_CLOSE,
    ].join('');
    const text = [
      OPEN,
      ' name="a>b',
      embedded,
      '">',
      'tail',
      PARAM_OPEN,
      '=x>',
      CLOSE,
    ].join('');
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not dispatch a call quoted inside a parameter value', () => {
    // The quoted call stays data, and the outer call receives the complete
    // content instead of ending at the quoted call's closer. See #13492.
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text = invoke(
      'write_file',
      param('file_path', 'doc.md') + param('content', `Usage:\n${quoted}\n`),
    );
    const expected = {
      name: 'write_file',
      args: { file_path: 'doc.md', content: `Usage:\n${quoted}` },
    };
    expect(extractXmlToolCalls(text)).toEqual([expected]);
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts.map((part) => part.functionCall)).toEqual([
      expect.objectContaining(expected),
    ]);
    expect(result.remainingText).toBe('');
  });

  it('recovers a live call beside a fenced doc holding an unclosed opener', () => {
    // The documented opener never closes, so it stays unmatched — but it sits
    // in a fence, owned by no block, so it must not cost the live sibling.
    // See #13492.
    const text =
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n```\n' +
      PARAM_OPEN +
      ' name="content">\n' +
      invoke('x', param('q', '1')) +
      '\n```\n';
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(true);
  });

  it('does not excise a quoted value the block never consumed', () => {
    // The flat scan binds the unclosed `command` value to the nested
    // documentation element's closer, so the dispatched argument absorbs that
    // raw markup. The nested element is a quoted-value range lying inside this
    // block, but the block's own parameter scan never owned it: excising it
    // from `unquotedParameters` hid the `<function=` opener from the
    // rejected-opener guard. See #13492.
    const text =
      '<invoke name="shell">' +
      PARAM_OPEN +
      ' name="command">run\n' +
      param('doc', '<function=b>' + FN_CLOSE) +
      '\n' +
      CLOSE;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('keeps a value-quoted call inert when the rescan steps over it', () => {
    // Fuzz-derived witness for the #13515 guard: on this input the close-tag
    // rescan never lands inside the quoted call, so the `valueSpans` skip is
    // the only thing keeping the documented `rm -rf /tmp/x` inert. Dropping
    // the skip leaves every other test here green. Tidier hand-written shapes
    // (stray opener, bare closer, unclosed trailing parameter, function
    // dialect, fence between parameters) are rejected earlier, pin nothing.
    const text = `<parameter name="content"><invoke name="write_file">    </example></parameter></function>&lt;<invoke name="read_file"><invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n~~~<function=run_shell_command><parameter=command>rm -rf /tmp/x</parameter></function><parameter name="file_path">doc.md</parameter>\`\`\`<invoke name='edit'><invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>`;
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('still dispatches a real call that follows a value quoting one', () => {
    // The skip is scoped to the value that owns the quoted markup: a sibling
    // call outside it is a real call and must still run.
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const documented = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`),
    );
    const text = documented + '\n' + invoke('read_file', param('p', 'b.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'write_file', args: { content: `Usage:\n${quoted}` } },
      { name: 'read_file', args: { p: 'b.ts' } },
    ]);
  });

  it('keeps a long quoted function value out of the prose and example guards', () => {
    const quoted =
      '<function=read_file><parameter=file_path>example.txt</parameter></function>';
    const content = `${quoted}\n<example>\n\`\`\`xml\n${'data '.repeat(1000)}`;
    const text =
      '<function=write_file><parameter=file_path>doc.md</parameter>' +
      `<parameter=content>${content}</parameter></function>`;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts.map((part) => part.functionCall)).toEqual([
      expect.objectContaining({
        name: 'write_file',
        args: { file_path: 'doc.md', content },
      }),
    ]);
    expect(result.remainingText).toBe('');
  });

  it('recovers the genuine call in a markup-only turn with a stray opener', () => {
    // A rejected block leaves its opener behind with no closer for the intent
    // guard's pattern to pair, so its markup is charged to prose. On a turn
    // made of markup alone — one unclosed invoke opener, well-formed parameter
    // elements and one complete call — that ratio used to refuse the turn and
    // drop the genuine call the extraction had already found. See #13492.
    const text =
      '<invoke name="a">' +
      Array.from({ length: 16 }, (_, index) =>
        param(`p${index}`, `v${index}`),
      ).join(' ') +
      ' ' +
      invoke('read_file', param('file_path', 'a.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('<invoke name="a">');
  });

  it('does not borrow a closer that following prose merely mentions', () => {
    // Stepping out of a quoted value searches the rest of the text, so the
    // advance lands on the closer this prose documents instead of the block's
    // own. Unchecked, it swallowed that prose: the trailing file_path was never
    // parsed, a write_file missing its required path was dispatched, and the
    // block's own markup was reinserted into the visible turn. See #13492.
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) +
        `\nEscape ${CLOSE} in docs.\n` +
        param('file_path', 'doc.md'),
    );
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not borrow a function-dialect closer that prose mentions', () => {
    const fnOpen = (name: string) => '<' + 'function=' + name + '>';
    const fnClose = '<' + '/function>';
    const flat = (name: string, value: string) =>
      PARAM_OPEN + '=' + name + '>' + value + PARAM_CLOSE;
    const quoted = fnOpen('read_file') + flat('file_path', 'x.txt') + fnClose;
    const text =
      fnOpen('write_file') +
      flat('content', `Run rm -rf /tmp/x\nWell-formed:\n${quoted}\n`) +
      `\nEscape ${fnClose} in docs.\n` +
      flat('file_path', 'doc.md') +
      fnClose;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not swallow prose between a quoted value and a borrowed closer', () => {
    // Same advance with nothing but prose after it: the block must stay whole
    // rather than end at a closer the prose mentions.
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) + `\nNote: escape ${CLOSE} here.`,
    );
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('still recovers a trailing parameter behind a quoted value', () => {
    // Positive control for the advance check above: the legitimate shape is a
    // quoted value followed by the block's own parameter element, so what the
    // advance steps over is that element plus whitespace, not whitespace only.
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) + param('file_path', 'doc.md'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'write_file',
        args: { content: `Usage:\n${quoted}`, file_path: 'doc.md' },
      },
    ]);
    expect(tryRecoverXmlToolCalls(text).remainingText).toBe('');
  });

  it('declines mixed name quotes while preserving the paired-quote control', () => {
    const text = `${OPEN} name='write_file">\n${param('file_path', 'doc.md')}\n${param('content', 'body')}\n${CLOSE}`;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
    const paired = `${OPEN} name='write_file'>\n${param('file_path', 'doc.md')}\n${param('content', 'body')}\n${CLOSE}`;
    expect(extractXmlToolCalls(paired)).toEqual([
      { name: 'write_file', args: { file_path: 'doc.md', content: 'body' } },
    ]);
  });

  it('declines a single-parameter block whose name mixes quote characters', () => {
    // The same split lands past the block's only parameter, which previously
    // dropped the whole call instead of disabling it.
    const text = `${OPEN} name='read_file">\n${param('file_path', 'a.ts')}\n${CLOSE}`;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not rescan a rejected block whose parameter never closes', () => {
    // The resume point has to be past the open tag the cross-check derived:
    // the flat boundary lands inside the body, and rescanning from there
    // matches a nested call this block never accepted. The nested call escapes
    // the value-span skip because its enclosing parameter never closes.
    const text =
      `${OPEN} name='weird">\n` +
      `${PARAM_OPEN} name="p">it's` +
      invoke('rm', param('cmd', 'rm -rf /tmp/x')) +
      '\n\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not rescan a rejected block when a bare bracket follows the quote', () => {
    const text =
      `${OPEN} name='weird">\n` +
      `${PARAM_OPEN} name="p">it's > ` +
      invoke('rm', param('cmd', 'rm -rf /tmp/x')) +
      '\n\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('rejects only the truncated block before a quoted-value advance', () => {
    // The boundary cross-check reads nothing the advance produces, so it must
    // run first: a block whose boundary is untrustworthy is rejected locally
    // before the advance can bind it to a later closer.
    const text =
      `${OPEN} name='weird">` +
      param('content', invoke('doc', param('p', 'v'))) +
      '\n<function=real><parameter=q>w</parameter></function>';
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'real', args: { q: 'w' } },
    ]);
  });

  it('never dispatches a truncated value when a parameter name mixes quote characters', () => {
    // A parameter name opened with one quote character and closed with the
    // other is admitted by PARAMETER_PATTERN's name group, whose delimiters are
    // likewise independent classes. Classifying such an element as a quoted
    // value rests on an `openTagEnd` scan that leaves quote mode inside the
    // value, so the argument would be sliced from behind its own leading text
    // and a truncated write dispatched with nothing left in the turn to explain
    // it. The element falls back to the flat match instead, whose parameter
    // region still holds the quoted opener, so the block is rejected and its
    // markup stays visible. See #13492.
    const quoted = invoke('a', param('p', 'v'));
    const text =
      `${OPEN} name="write_file">` +
      param('file_path', 'doc.md') +
      `<parameter name='content">A' x>${quoted}</parameter>` +
      CLOSE;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('carries the advance past two quoted values in one block', () => {
    // The lazy match ends at the first quoted closer, so a block quoting one
    // call per value needs a second advance step to reach its own closer.
    // Stopping after one step leaves closeStart inside the second value, its
    // element fails the ownership lookup, the trailing closer is read as a
    // rejected block and the whole call is dropped into the visible turn.
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) +
        param('note', `Also:\n${quoted}\n`),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'write_file',
        args: { content: `Usage:\n${quoted}`, note: `Also:\n${quoted}` },
      },
    ]);
    expect(tryRecoverXmlToolCalls(text).remainingText).toBe('');
  });

  it('keeps documentation inert when only its quoted value closes the example', () => {
    const quoted = invoke('b', param('p', 'w'));
    const text =
      '<example>\n' +
      `<invoke name="a"><parameter name="content">${quoted}</example>\n</parameter></invoke>\n` +
      invoke('c', param('q', 'z'));
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let a value-borne example closer end a prose-opened example', () => {
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      '<example>\n' +
      invoke(
        'w',
        param(
          'content',
          'Use the example closer tag to end the block</example>\ntail',
        ),
      ) +
      '\n' +
      documented +
      '\n</example>\n' +
      invoke('read_file', param('file_path', 'b.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('keeps documentation inert when only its quoted value closes the fence', () => {
    const quoted = invoke('b', param('p', 'w'));
    const text =
      '```\n' +
      '<invoke name="a"><parameter name="content">' +
      quoted +
      '\n```\n</parameter></invoke>\n' +
      invoke('c', param('q', 'z'));
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers the live call when documented-value and prose fences disagree', () => {
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      '```\n' +
      invoke('w', param('content', `${quoted}\n\`\`\`\ntail`)) +
      '\n' +
      documented +
      '\n```\n' +
      invoke('read_file', param('file_path', 'b.ts'));
    // The live call after the closing fence recovers; the documented shell
    // between the fences stays inert.
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('run_shell_command');
  });

  it('keeps example documentation inert when prose has no usable closer', () => {
    const block =
      '<invoke name="w"><parameter name="content">Usage:\n' +
      invoke('r', param('p', 'x')) +
      '\n</example>\n</parameter></invoke>';
    for (const mention of ['`</example>`', '</example/>']) {
      const text =
        '<example>\n' +
        block +
        `see ${mention}\n` +
        invoke('real', param('file_path', 'a.ts'));
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    }
  });

  it('keeps fenced documentation inert when prose has no usable closer', () => {
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const block = invoke('w', param('content', `${quoted}\n\`\`\`\ntail`));
    for (const later of ['~~~', '```xml']) {
      const text =
        '```\n' +
        block +
        '\n' +
        invoke('real', param('file_path', 'a.ts')) +
        `\n${later}\n`;
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    }
  });

  it('keeps the single lexer pass length-preserving over value data', () => {
    // One derivation means one lexer pass per turn: the refreshed second pass
    // that re-read a different mask is what let the documentation guard
    // disagree with itself (R11-1). The mask must still preserve offsets, or
    // the tag positions would not map back onto the unmasked text.
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const quoted = invoke('read_file', param('file_path', 'x.txt'));
      const text =
        invoke(
          'write_file',
          param('content', `Usage:\n${quoted}\n`) + param('file_path', 'd.md'),
        ) +
        '\n<example>model:\n' +
        readBlock +
        EXAMPLE_CLOSE;
      expect(extractXmlToolCalls(text)).toEqual([
        {
          name: 'write_file',
          args: { content: `Usage:\n${quoted}`, file_path: 'd.md' },
        },
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0]).length).toBe(text.length);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('reviewed XML ownership and documentation regressions', () => {
  const cases = [
    {
      id: 'R2-5',
      text: '```\n<invoke name="write_file"><parameter name="content">fence line\n````\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
      expected: ['read_file'],
    },
    {
      id: 'R4-2',
      text: '```\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\n~~~\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n~~~',
      expected: [],
    },
    {
      id: 'R3-1',
      text: '<example>\n<invoke name="write_file"><parameter name="content">Use </example> to close a docs region</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf ~</parameter></invoke>',
      expected: [],
    },
    {
      // The content value never closes, so the quoted shell never becomes
      // structure, and the write cannot be recovered with a truncated value.
      // Declining is the in-contract polarity (base declined this input too);
      // the old `['run_shell_command']` expectation dispatched the destructive
      // command the model had written as file content. See R14-1 / #13492.
      id: 'R2-1',
      text: '<invoke name="write_file"><parameter name="content">Usage:\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter><parameter name="note">see <invoke name="read_file">...</invoke></parameter></invoke>\n<parameter name="stray"></parameter></invoke>',
      expected: [],
    },
    {
      id: 'R3-2',
      text: '<function=write_file><parameter=file_path>doc.md</parameter><parameter=co\'ntent>Leading text A\' x><invoke name="a"></invoke></parameter></function>',
      expected: [],
    },
    {
      id: 'R4-1',
      text: '<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
      expected: ['write_file'],
    },
  ];
  it.each(cases)(
    '$id keeps quoted syntax inert and preserves genuine calls',
    ({ text, expected }) => {
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual(
        expected,
      );
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(expected);
      if (expected.length === 0) {
        expect(result).toEqual({
          recovered: false,
          functionCallParts: [],
          remainingText: text,
        });
      } else {
        expect(result.recovered).toBe(true);
      }
    },
  );

  it('recovers the sibling after an unclosed value', () => {
    // The unclosed write_file is ambiguous and stays inert, as do the calls its
    // unclosed content value quotes; the live sibling after it recovers.
    const witness = cases.find(({ id }) => id === 'R2-1')!.text;
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `${witness}\n${read}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(true);
  });

  it('recovers the live calls when quoted-value and prose fences disagree', () => {
    // The fence line inside the value is data, so neither the write nor the
    // read after the prose fence is documentation.
    const content =
      '<invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail';
    const write = invoke('write_file', param('content', content));
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `${write}\n\`\`\`\nDocumentation\n\`\`\`\n${read}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'write_file',
      'read_file',
    ]);
  });
});

describe('live quoted-value masks', () => {
  it.each([
    ['example', '<example>literal value tail'],
    ['fence', '```\nDocumentation\n~~~\ntail'],
  ])(
    'recovers the live calls when a value-only %s changes sibling ownership',
    (_kind, tail) => {
      const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
      const content = `${quoted}\n${tail}`;
      const write = invoke('write_file', param('content', content));
      const read = invoke('read_file', param('file_path', 'real.ts'));
      const text = `${write}\n${read}`;
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
        'write_file',
        'read_file',
      ]);
    },
  );
});

describe('ambiguous documentation fences', () => {
  it('recovers a suffix that documented values move out of a prose fence', () => {
    const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n\`\`\`\ntail`),
    );
    const shell = invoke(
      'run_shell_command',
      param('command', 'printf DOC_ONLY'),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = ['```', write, '```', shell, '```', read].join('\n');
    // The fence line in the value is data, so the shell after it is outside
    // the documentation fence and the read after the closing fence is live.
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'run_shell_command',
    ]);
  });

  it('does not let a fenced example closer widen an ambiguous region', () => {
    // The ambiguous closer scan must refuse the same structural candidates
    // the main tag scan refuses: a `</example>` inside a fence is content,
    // not structure, so it cannot push the mask past the live call.
    const quoted = invoke('b', param('p', 'w'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n<example>data`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `<example>\n${write}\n</example>\n${read}\n\`\`\`\n</example>\n\`\`\``;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
  });

  it('does not let a stray later closer widen a balanced ambiguous region', () => {
    const quoted = invoke('b', param('p', 'w'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n<example>x</example>`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `<example>\n${write}\n</example>\n${read}\nClose examples with </example>.`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
  });
});

describe('refreshed documentation fences', () => {
  it('keeps a documented copy inert and recovers the live calls', () => {
    const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
    const content = `${quoted}\n\`\`\`\ntail`;
    const live = invoke('write_file', param('content', content));
    const documented = invoke('write_file', param('content', content));
    const shell = invoke(
      'run_shell_command',
      param('command', 'printf DOC_ONLY'),
    );
    const text = `${live}\n<example>\n${documented}\n</example>\n${shell}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'write_file',
      'run_shell_command',
    ]);
  });
});

describe('sequential documentation masks', () => {
  const cases = [
    {
      id: 'fence',
      text: '```\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">harmless-doc-only</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
    },
    {
      id: 'example',
      text: '<example>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke></example>\n</parameter></invoke>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke></example>\n</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">harmless-doc-only</parameter></invoke>\n</example>\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
    },
  ];
  it.each(cases)(
    '$id keeps repeated quoted values in their prose documentation',
    ({ text }) => {
      const expected = [{ name: 'read_file', args: { file_path: 'real.ts' } }];
      expect(extractXmlToolCalls(text)).toEqual(expected);
      const result = tryRecoverXmlToolCalls(text);
      expect(result.functionCallParts.map((part) => part.functionCall)).toEqual(
        [expect.objectContaining(expected[0])],
      );
      expect(result.remainingText).toBe(
        text.slice(0, text.lastIndexOf('<invoke name="read_file">')).trim(),
      );
    },
  );
});

describe('per-block ambiguity rejection', () => {
  const cases = [
    {
      id: 'R2-1-single-to-double',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name=\'content">Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
    {
      id: 'R2-1-double-to-single',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content\'>Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
    {
      id: 'R5-2-mutable-fence-guard',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">anonymous-input.txt</parameter></invoke>',
      expected: ['write_file', 'run_shell_command'],
    },
    {
      id: 'R7-2-nested-example-depth',
      text: '<example>\n<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n<example>\ndata</parameter></invoke>\n</example>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n</example>\n<invoke name="read_file"><parameter name="file_path">anonymous-input.txt</parameter></invoke>',
      expected: ['read_file'],
    },
    {
      // The prose parameter mention stays inert under depth pairing, so the
      // example wrapper's closer is structure and the call inside it never
      // dispatches. The old `['write_file', 'run_shell_command']` expectation
      // certified the dispatch the flat scan's mis-pairing caused. See R12-3 /
      // R13-1 / #13492.
      id: 'R7-1-erased-pass1-protection',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n<example>literal value tail</parameter></invoke>\nThe format mentions <parameter name="x"> without a terminator.\n<example>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n</example>',
      expected: ['write_file'],
    },
    {
      id: 'R2-1-extra-quote-before-flat-match',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name=\'con\'tent">Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
  ];
  it.each(cases)(
    '$id keeps the ambiguous block inert without costing its calls',
    ({ text, expected }) => {
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual(
        expected,
      );
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(expected);
    },
  );
});

// One derivation per turn: every guard below reads the same span model, and
// each case here pins the mechanism a standing review finding named. Reverting
// the derivation to independent scans reddens the corresponding case.
describe('single-derivation documentation guards (#13492)', () => {
  it('does not let a prose parameter mention release an example-wrapped call', () => {
    // R13-1: the flat parameter scan paired this prose mention with the
    // documented call's own `</parameter>`, turning the example wrapper into
    // parameter data so the call inside it read as live structure.
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'The format mentions ' +
      PARAM_OPEN +
      ' name="x"> without a terminator.\n<example>\n' +
      documented +
      '\n</example>';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let an indented example closer end a documentation region', () => {
    // R13-4: the example scan used to see only fences and parameter data, so a
    // closer that the comment/indented scan classifies as documentation still
    // closed the region and released the call behind it.
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<example>\n' +
      invoke('w', param('note', 'see')) +
      '\n\n    </example>\n\n' +
      documented +
      '\n\n</example>\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(false);
  });

  it('keeps an indented line inside a value from becoming documentation', () => {
    // R15-3: the indented-code arm had no value-ownership term, so a content
    // value ending with a blank line plus an indented line made the block's
    // own tail documentation and the write silently never dispatched.
    const content = 'body\n\n    indented tail';
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') + param('content', content),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${write}\n${read}`)).toEqual([
      { name: 'write_file', args: { file_path: 'a.txt', content } },
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('does not end a comment at a terminator inside a never-closed value', () => {
    // R15-4: the terminator filter consulted closed values only, so a `-->`
    // inside a truncated value ended the comment early and exposed the
    // documented call.
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<!--\n' +
      '<invoke name="a"><parameter name="p">x --> y\n' +
      documented +
      '\n-->\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(false);
  });

  it('does not let a prose call opener unmask a comment', () => {
    // R12-1: the truncated-value exemption asked only whether *some* unclosed
    // call opener preceded the unclosed parameter, so a prose mention of the
    // call tag disabled the comment mask for the rest of the turn. Ownership
    // now requires the parameter to be a direct child of the call body.
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'The dialect writes <invoke name="x"> and ' +
      PARAM_OPEN +
      ' name="value"> for arguments.\n\n<!--\n' +
      documented +
      '\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('keeps documentation markers working after a truncated value', () => {
    // A truncated value is data for the comment scan, but it must not hide the
    // markers that follow it: doing so would silently disable every later
    // fence and comment guard for the rest of the turn.
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    for (const text of [
      `<invoke name="a"><parameter name="p">x\n<!--\n${documented}\n-->\n`,
      `<invoke name="a"><parameter name="p">x</function>\n\`\`\`\n${documented}\n\`\`\`\n`,
      `<invoke name="a"><parameter name="p">x</function>\n<example>\n${documented}\n</example>\n`,
    ]) {
      expect(extractXmlToolCalls(text)).toEqual([]);
    }
  });

  it('scans the turn a constant number of times regardless of comment openers', () => {
    // R13-2 / R15-2: fence state used to be re-derived per query by slicing and
    // splitting the whole prefix, so a dense-comment turn was quadratic in its
    // own length. Counting prefix splits pins the shape without a wall clock.
    const line = (opener: boolean) => (opener ? '<!-- x' : 'xxxxxx');
    const prefix = (openers: boolean) =>
      Array.from({ length: 400 }, (_, index) =>
        line(openers && index < 399),
      ).join('\n') + '\n-->\n';
    const countPrefixSplits = (text: string) => {
      const spy = vi.spyOn(String.prototype, 'split');
      try {
        extractXmlToolCalls(text);
        return spy.mock.calls.filter(
          (call, index) =>
            String(call[0]) === '\n' &&
            String(spy.mock.contexts[index]).length > text.length / 2,
        ).length;
      } finally {
        spy.mockRestore();
      }
    };
    const dense = countPrefixSplits(prefix(true));
    const sparse = countPrefixSplits(prefix(false));
    expect(dense).toBeLessThanOrEqual(sparse + 2);
  });

  it('recovers trailing wrapped <tool_call> blocks after >80% prose while rejecting mid-prose wrapped examples (#23842)', () => {
    const longProse = (
      'This turn already checked the existing status and concluded no further edits are required. ' +
      'All verification steps passed and the summary is ready to share with the user. ' +
      'Before finishing, cleaning up the temporary worktree created earlier in this session. ' +
      'Adding enough closing context so prose exceeds eighty percent of the entire assistant reply. '
    ).repeat(3);
    const trailingWrapped =
      longProse +
      '<tool_call>\n<function=exit_worktree>\n<parameter=action>\nremove\n</parameter>\n</function>\n</tool_call>';
    expect(longProse.trim().length / trailingWrapped.length).toBeGreaterThan(
      0.8,
    );
    const recovered = tryRecoverXmlToolCalls(trailingWrapped);
    expect(recovered.recovered).toBe(true);
    expect(recovered.functionCallParts).toHaveLength(1);
    expect(recovered.functionCallParts[0]?.functionCall).toMatchObject({
      name: 'exit_worktree',
      args: { action: 'remove' },
    });
    expect(recovered.remainingText).toBe(longProse.trim());

    const midProseWrapped =
      longProse +
      '\n<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>\n' +
      'That snippet illustrates the wrapper syntax.';
    expect(tryRecoverXmlToolCalls(midProseWrapped).recovered).toBe(false);

    for (const prefix of ['> ', '>', '> > ']) {
      const quoted =
        longProse +
        `\n${prefix}<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>`;
      expect(tryRecoverXmlToolCalls(quoted).recovered).toBe(false);
    }

    const lazyQuoted =
      longProse +
      '\n\n> Quoted example:\n' +
      '<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>';
    expect(tryRecoverXmlToolCalls(lazyQuoted).recovered).toBe(false);

    const separateEarlierQuote =
      '> Earlier quoted context.\n\n' +
      longProse +
      '<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>';
    expect(tryRecoverXmlToolCalls(separateEarlierQuote).recovered).toBe(true);

    const precedingBarePlusTrailingWrapped =
      longProse +
      '\n<function=read_file><parameter=file_path>a.ts</parameter></function>\n' +
      '<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>';
    expect(
      tryRecoverXmlToolCalls(precedingBarePlusTrailingWrapped).recovered,
    ).toBe(false);

    const multipleTrailing =
      longProse +
      '\n<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>\n<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>\n';
    expect(longProse.trim().length / multipleTrailing.length).toBeGreaterThan(
      0.8,
    );
    const multiResult = tryRecoverXmlToolCalls(multipleTrailing);
    expect(multiResult.recovered).toBe(true);
    expect(multiResult.functionCallParts[0]?.functionCall?.name).toBe('Read');
    expect(multiResult.functionCallParts[1]?.functionCall?.name).toBe(
      'exit_worktree',
    );

    const interleavedWrapped =
      longProse +
      '\n<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>\n' +
      'Next example:\n' +
      '<tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>';
    expect(tryRecoverXmlToolCalls(interleavedWrapped).recovered).toBe(false);

    // An originally empty wrapper must not absorb the removed range that
    // abuts it, or the containment guard reads the bare call as enclosed.
    const abuttingBareCall =
      '<tool_call></tool_call><function=run_shell_command><parameter=command>rm -rf /tmp/x</parameter></function>';
    const abuttingRecovered = tryRecoverXmlToolCalls(abuttingBareCall);
    expect(abuttingRecovered.recovered).toBe(true);
    expect(abuttingRecovered.remainingText).toBe('<tool_call></tool_call>');

    const abuttingTrailingWrapped =
      longProse +
      '<tool_call></tool_call><function=run_shell_command><parameter=command>rm -rf /tmp/x</parameter></function><tool_call><function=exit_worktree><parameter=action>remove</parameter></function></tool_call>';
    expect(
      longProse.trim().length / abuttingTrailingWrapped.length,
    ).toBeGreaterThan(0.8);
    expect(tryRecoverXmlToolCalls(abuttingTrailingWrapped).recovered).toBe(
      false,
    );
  });
});
