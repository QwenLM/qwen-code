/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamEventType } from './llm-chat.js';
import {
  content,
  fnCall,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import {
  collectWithTimerAdvance,
  createHarness,
  send,
  textStream,
} from './llm-chat.retry-backoff.test-helper.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

describe('LlmChat empty Markdown headings', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('omits empty headings from request history but keeps literal replies and the original transcript', () => {
    const { chat } = createHarness();
    const history = [
      userText('Reply with ##'),
      modelText('##'),
      userText('Explain the difference'),
      modelText(' ## '),
      userText('Please continue'),
      modelText('## Answer'),
    ];
    chat.setHistory(history);

    expect(chat.getHistory(true)).toEqual([
      history[0],
      history[1],
      content(
        'user',
        { text: 'Explain the difference' },
        { text: 'Please continue' },
      ),
      history[5],
    ]);
    expect(chat.getHistory()).toEqual(history);
  });

  it('ignores headings in injected context and differently sized markers', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    generateContentStream
      .mockResolvedValueOnce(textStream('##'))
      .mockResolvedValueOnce(textStream('###'));
    const message = [
      { text: '<system-reminder>## Options</system-reminder>' },
      { text: 'Reply with ###' },
    ];
    const stream = await chat.sendMessageStream(
      'test-model',
      { message },
      'heading-context',
    );
    const { caughtError } = await collectWithTimerAdvance(stream, [10_000]);
    expect(caughtError).toBeUndefined();
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(chat.getHistory(true).at(-1)).toEqual(modelText('###'));
  });

  it('reports a persistent empty heading after two retries', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    generateContentStream.mockImplementation(async () => textStream('##'));
    const { caughtError } = await collectWithTimerAdvance(
      await send(chat, 'empty-heading-fail'),
      [30_000],
    );
    expect(caughtError).toMatchObject({ type: 'EMPTY_MARKDOWN_HEADING' });
    expect(generateContentStream).toHaveBeenCalledTimes(3);
    expect(chat.getHistory()).toEqual([userText('test')]);
  });

  it.each([
    ['Reply with exactly ##', '##', ''],
    ['Explain', '##', ' Heading'],
    ['Explain', 'Answer\n\n##', ''],
    ['Confirm', '是', ''],
  ])('preserves valid text for %s (%s%s)', async (message, prefix, suffix) => {
    const { chat, generateContentStream } = createHarness();
    generateContentStream.mockResolvedValueOnce(
      streamOf(
        modelChunk([{ text: prefix }]),
        modelChunk([{ text: suffix }], 'STOP'),
      ),
    );
    const stream = await chat.sendMessageStream(
      'test-model',
      { message },
      'valid-heading',
    );
    let visible = '';
    for await (const event of stream) {
      if (event.type === StreamEventType.CHUNK) {
        for (const part of event.value.candidates?.[0]?.content?.parts ?? []) {
          visible += part.text ?? '';
        }
      }
    }
    expect(visible).toBe(prefix + suffix);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(chat.getHistory(true)).toEqual([
      userText(message),
      modelText(prefix + suffix),
    ]);
  });

  it('does not retry a heading followed by a tool call', async () => {
    const { chat, generateContentStream } = createHarness();
    const call = fnCall('read_file', {}, 'call-1');
    generateContentStream.mockResolvedValueOnce(
      streamOf(modelChunk([{ text: '##' }]), modelChunk([call], 'STOP')),
    );
    const stream = await send(chat, 'heading-tool');
    const calls = [];
    for await (const event of stream) {
      if (event.type === StreamEventType.CHUNK) {
        for (const part of event.value.candidates?.[0]?.content?.parts ?? []) {
          if (part.functionCall) calls.push(part.functionCall);
        }
      }
    }
    expect(calls).toEqual([call.functionCall]);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });
});
