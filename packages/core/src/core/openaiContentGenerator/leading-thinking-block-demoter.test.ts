/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  LeadingThinkingBlockDemoter,
  MAX_TAG_PREFIX_LENGTH,
} from './leading-thinking-block-demoter.js';

const textPart = (text: string) => ({ text });
const thoughtPart = (text: string) => ({ text, thought: true });

describe('LeadingThinkingBlockDemoter', () => {
  it('holds a leading block until a visible answer arrives', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse('<thinking>\nsecret reasoning\n</thinking>', false),
    ).toEqual([]);
    expect(demoter.parse('\n\nVisible answer', false)).toEqual([
      thoughtPart('\nsecret reasoning\n'),
      textPart('\n\nVisible answer'),
    ]);
  });

  it('demotes consecutive balanced blocks and stops at the answer', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse(
        '<think>first</think>\n<thinking>second</thinking>Answer <think>literal</think>',
        true,
      ),
    ).toEqual([
      thoughtPart('first\n'),
      thoughtPart('second'),
      textPart('Answer <think>literal</think>'),
    ]);
  });

  it('keeps a nested block whole instead of splitting its inner tags', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse(
        '<thinking>outer <think>literal</think></thinking>answer',
        true,
      ),
    ).toEqual([
      thoughtPart('outer <think>literal</think>'),
      textPart('answer'),
    ]);
  });

  it('keeps whitespace that precedes the first block', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse('\n\n<thinking>hidden</thinking>Answer', true),
    ).toEqual([textPart('\n\n'), thoughtPart('hidden'), textPart('Answer')]);
  });

  it('buffers a block split across calls', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.parse('<thi', false)).toEqual([]);
    expect(demoter.parse('nk>hidden</thi', false)).toEqual([]);
    expect(demoter.parse('nk> answer', false)).toEqual([
      thoughtPart('hidden'),
      textPart(' answer'),
    ]);
  });

  it('releases a block-only response verbatim at the end', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>\nreasoning\n</thinking>';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.parse('', true)).toEqual([textPart(content)]);
  });

  it('reports an unclosed leading block when flushed at a clean end', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>reasoning';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [],
      unclosed: true,
    });
  });

  it('flushes a balanced block-only response without an unclosed flag', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>\nreasoning\n</thinking>';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [textPart(content)],
      unclosed: false,
    });
  });

  it('releases a whitespace-only tail after a balanced block', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>a</thinking>\n\n';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [textPart(content)],
      unclosed: false,
    });
  });

  it('flushes a resolved answer through the demotion rule', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse('<thinking>hidden</thinking>\n\nAnswer', false),
    ).toEqual([thoughtPart('hidden'), textPart('\n\nAnswer')]);
    expect(demoter.flush()).toEqual({ parts: [], unclosed: false });
  });

  it.each([
    'Visible answer\n<think>literal</think>',
    '```xml\n<think>literal</think>\n```',
  ])(
    'passes through a response that does not lead with a block: %s',
    (text) => {
      const demoter = new LeadingThinkingBlockDemoter();

      expect(demoter.parse(text, true)).toEqual([textPart(text)]);
    },
  );

  it('releases an unresolved opening prefix past the cap', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const prefix = `<think${' '.repeat(MAX_TAG_PREFIX_LENGTH)}`;

    expect(prefix.length).toBeGreaterThan(MAX_TAG_PREFIX_LENGTH);
    expect(demoter.parse(prefix, false)).toEqual([textPart(prefix)]);
    expect(demoter.parse(' answer', false)).toEqual([textPart(' answer')]);
  });

  it('demotes a balanced block larger than the old buffer cap', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const body = 'x'.repeat(70 * 1024);
    const content = `<thinking>${body}</thinking>\n\nAnswer`;
    const parts = [];

    for (let offset = 0; offset < content.length; offset += 4096) {
      parts.push(...demoter.parse(content.slice(offset, offset + 4096), false));
    }
    parts.push(...demoter.parse('', true));

    expect(parts).toEqual([thoughtPart(body), textPart('\n\nAnswer')]);
  });

  it('uses the converter whitespace class inside tags', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(
      demoter.parse('<thinking\u3000>hidden</thinking\u3000>\n\nAnswer', true),
    ).toEqual([thoughtPart('hidden'), textPart('\n\nAnswer')]);
  });

  it('reports an unresolved leading prefix at a clean end', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.parse('<thi', false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [textPart('<thi')],
      unclosed: true,
    });
  });

  it('demotes a block-only response on a tool-call finish', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.parse('<thinking>hidden</thinking>', false)).toEqual([]);
    expect(demoter.flush(true)).toEqual({
      parts: [thoughtPart('hidden')],
      unclosed: false,
    });
  });

  it('keeps a balanced block followed by an unclosed one visible', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>a</thinking><thinking>b';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [textPart(content)],
      unclosed: false,
    });
  });

  it('keeps a balanced block followed by an unresolved prefix visible', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>a</thinking><think';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.flush()).toEqual({
      parts: [textPart(content)],
      unclosed: false,
    });
  });

  it('keeps a fenced closing tag inside the block body', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content =
      '<thinking>plan\n```html\n</thinking>\nrest\n```\nmore</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('plan\n```html\n</thinking>\nrest\n```\nmore'),
      textPart('\nAnswer'),
    ]);
  });

  it('holds a fence marker split across deltas', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.parse('<thinking>plan\n``', false)).toEqual([]);
    expect(demoter.parse('`html\n</thinking>\nrest\n``', false)).toEqual([]);
    expect(demoter.parse('`\nmore</thinking>\nAnswer', true)).toEqual([
      thoughtPart('plan\n```html\n</thinking>\nrest\n```\nmore'),
      textPart('\nAnswer'),
    ]);
  });

  it('treats a tilde fence the same as backticks', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content =
      '<thinking>plan\n~~~\n</thinking>\nrest\n~~~\nmore</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('plan\n~~~\n</thinking>\nrest\n~~~\nmore'),
      textPart('\nAnswer'),
    ]);
  });

  it('does not close a longer fence with a shorter marker', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content =
      '<thinking>plan\n````\n</thinking>\n```\nmore\n````\n</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('plan\n````\n</thinking>\n```\nmore\n````\n'),
      textPart('\nAnswer'),
    ]);
  });

  it('does not treat an indented fence as a fence', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>plan\n    ```\n</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('plan\n    ```\n'),
      textPart('\nAnswer'),
    ]);
  });

  it('recognizes a CRLF fenced block', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const crlf = String.fromCharCode(13, 10);
    const content = [
      '<thinking>plan',
      '```html',
      '</thinking>',
      'rest',
      '```',
      'more</thinking>',
      'Answer',
    ].join(crlf);
    const thought = [
      'plan',
      '```html',
      '</thinking>',
      'rest',
      '```',
      'more',
    ].join(crlf);

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart(thought),
      textPart(crlf + 'Answer'),
    ]);
  });

  it('keeps an inline code span inside the block body', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content =
      '<thinking>quote `</thinking>` inline code</thinking>Answer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('quote `</thinking>` inline code'),
      textPart('Answer'),
    ]);
  });

  it('treats a fence on the opening tag line as a literal region', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content =
      '<thinking>```python\nprint("hi")\n```\nreasoning</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('```python\nprint("hi")\n```\nreasoning'),
      textPart('\nAnswer'),
    ]);
  });

  it('rejects a backtick fence whose info string contains a backtick', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>plan\n```bash```\n</thinking>\nAnswer';

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart('plan\n```bash```\n'),
      textPart('\nAnswer'),
    ]);
  });

  it('keeps an indented code line inside the block body', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const nl = String.fromCharCode(10);
    const content = [
      '<thinking>plan',
      '',
      '    </thinking>',
      'more</thinking>',
      'Answer',
    ].join(nl);

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart(['plan', '', '    </thinking>', 'more'].join(nl)),
      textPart(nl + 'Answer'),
    ]);
  });

  it('bounds an inline span at the paragraph break', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const nl = String.fromCharCode(10);
    const content = [
      '<thinking>run `grep to check',
      '',
      '</thinking>',
      'Answer uses `x`.',
    ].join(nl);

    expect(demoter.parse(content, true)).toEqual([
      thoughtPart(['run `grep to check', ''].join(nl) + nl),
      textPart(nl + 'Answer uses `x`.'),
    ]);
    expect(demoter.flush().unclosed).toBe(false);
  });

  it('demotes a large single-delta inline-code block', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const nl = String.fromCharCode(10);
    const line = 'reasoning `code` line' + nl;
    const body = line.repeat(3000);
    const content = '<thinking>' + body + '</thinking>' + nl + 'Answer';

    const parts = demoter.parse(content, true);

    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ text: body, thought: true });
    expect(parts[1]).toEqual({ text: nl + 'Answer' });
  });

  it('rejects an unclosed fence at the end of the block', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<thinking>plan\n```html\n</thinking>';

    expect(demoter.parse(content, true)).toEqual([]);
    expect(demoter.flush().unclosed).toBe(true);
  });

  it('discards buffered text on request', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const content = '<think>unfinished';

    expect(demoter.parse(content, false)).toEqual([]);
    expect(demoter.discard()).toBe(content.length);
    expect(demoter.parse(' more', false)).toEqual([textPart(' more')]);
  });

  it('treats a non-tag less-than sign as block body', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.parse('<thinking>a < b', false)).toEqual([]);
    expect(demoter.parse('</thinking>Answer', true)).toEqual([
      thoughtPart('a < b'),
      textPart('Answer'),
    ]);
  });

  it('returns no parts when flushed empty', () => {
    const demoter = new LeadingThinkingBlockDemoter();

    expect(demoter.flush()).toEqual({ parts: [], unclosed: false });
  });

  it('keeps a long whitespace run before the first block', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const whitespace = ' '.repeat(1024);

    expect(demoter.parse(whitespace, false)).toEqual([]);
    expect(demoter.parse('<thinking>hidden</thinking>Answer', false)).toEqual([
      textPart(whitespace),
      thoughtPart('hidden'),
      textPart('Answer'),
    ]);
  });

  it('keeps a long separator between blocks', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const separator = ' '.repeat(1024);

    expect(demoter.parse('<thinking>a</thinking>', false)).toEqual([]);
    expect(
      demoter.parse(`${separator}<thinking>b</thinking>Answer`, false),
    ).toEqual([
      thoughtPart(`a${separator}`),
      thoughtPart('b'),
      textPart('Answer'),
    ]);
  });

  it('keeps a long separator before the answer', () => {
    const demoter = new LeadingThinkingBlockDemoter();
    const separator = ' '.repeat(1024);

    expect(demoter.parse('<thinking>a</thinking>', false)).toEqual([]);
    expect(demoter.parse(separator, false)).toEqual([]);
    expect(demoter.parse('Answer', false)).toEqual([
      thoughtPart('a'),
      textPart(`${separator}Answer`),
    ]);
  });
});
