/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { Content, Part } from '@google/genai';
import { AnthropicContentConverter } from './converter.js';
import {
  content,
  fnCall,
  fnResponse,
  userText,
} from '../../test-utils/model-fixtures.js';
import {
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
  withThoughtSignatureOrigin,
} from '../../utils/thoughtUtils.js';

describe('AnthropicContentConverter thoughtSignature origin isolation', () => {
  const converter = new AnthropicContentConverter('claude-opus-4-6');

  it('tags non-empty Anthropic thinking signatures with anthropic origin and skips tagging empty signatures', () => {
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      content: [
        { type: 'thinking', thinking: 'signed plan', signature: 'ant-sig-1' },
        { type: 'thinking', thinking: '', signature: 'ant-empty-text-sig' },
        { type: 'thinking', thinking: 'unsigned plan', signature: '' },
        { type: 'text', text: 'answer' },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as unknown as Anthropic.Message;

    const parts =
      converter.convertAnthropicResponseToLlm(message).candidates?.[0]?.content
        ?.parts ?? [];
    expect(parts).toEqual([
      {
        text: 'signed plan',
        thought: true,
        thoughtSignature: 'ant-sig-1',
        partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic' },
      },
      {
        text: '',
        thought: true,
        thoughtSignature: 'ant-empty-text-sig',
        partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic' },
      },
      {
        text: 'unsigned plan',
        thought: true,
        thoughtSignature: '',
      },
      { text: 'answer' },
    ]);
  });

  it('drops Gemini empty-text signed thought blocks and strips Gemini signatures from visible thoughts', () => {
    const geminiEmptyThought: Part = withThoughtSignatureOrigin(
      { text: '', thought: true, thoughtSignature: 'gem-empty-sig' },
      'gemini',
    );
    const geminiVisibleThought: Part = withThoughtSignatureOrigin(
      {
        text: 'Gemini reasoning summary',
        thought: true,
        thoughtSignature: 'gem-visible-sig',
      },
      'gemini',
    );
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'question' }] },
      {
        role: 'model',
        parts: [
          geminiEmptyThought,
          geminiVisibleThought,
          { text: 'Visible answer' },
        ],
      },
      { role: 'user', parts: [{ text: 'follow-up' }] },
    ];

    const bare = converter.convertLlmRequestToAnthropic({
      model: 'claude-opus-4-6',
      contents,
    });
    expect(bare.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Gemini reasoning summary' },
      { type: 'text', text: 'Visible answer' },
    ]);

    const adaptiveProxy = converter.convertLlmRequestToAnthropic(
      { model: 'claude-opus-4-6', contents },
      { demoteForeignThoughtToText: true },
    );
    expect(adaptiveProxy.messages[1]?.content).toEqual([
      { type: 'text', text: 'Gemini reasoning summary' },
      { type: 'text', text: 'Visible answer' },
    ]);

    const nativeStrict = converter.convertLlmRequestToAnthropic(
      { model: 'claude-opus-4-6', contents },
      { dropUnsignedAssistantThinking: true },
    );
    expect(nativeStrict.messages[1]?.content).toEqual([
      { type: 'text', text: 'Visible answer' },
    ]);

    // Caller-owned history keeps original Gemini signatures intact.
    expect(geminiEmptyThought.thoughtSignature).toBe('gem-empty-sig');
    expect(geminiVisibleThought.thoughtSignature).toBe('gem-visible-sig');
  });

  it('omits foreign thinking during a native tool loop without relaxing native validation', () => {
    const call = fnCall('read_file', {}, 'c1');
    const convert = (thought: Part, tool = call) =>
      converter.convertLlmRequestToAnthropic(
        {
          model: 'claude-opus-4-6',
          contents: [
            userText('read'),
            content('model', thought, tool),
            content('user', fnResponse('read_file', { output: 'ok' }, 'c1')),
          ],
        },
        { dropUnsignedAssistantThinking: true, enableCacheControl: false },
      );
    const unsigned = { text: 'planning', thought: true };
    const foreign = withThoughtSignatureOrigin(
      { ...unsigned, thoughtSignature: 'gem-sig' },
      'gemini',
    );
    const { messages } = convert(foreign);
    expect(messages[1]?.content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'read_file', input: {} },
    ]);
    expect(messages[2]?.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'c1' },
    ]);
    expect(foreign.thoughtSignature).toBe('gem-sig');
    const importedCall = withThoughtSignatureOrigin(
      { ...call, thoughtSignature: 'gem-call' },
      'gemini',
    );
    expect(convert(unsigned, importedCall).messages).toEqual(messages);
    expect(() => convert(unsigned)).toThrow('thinking signature is missing');
  });

  it('drops OpenAI Chat and OpenAI Responses foreign signatures on Anthropic wire', () => {
    const responsesSig = JSON.stringify({
      id: 'rs_1',
      encrypted_content: 'gAAAAABenc',
    });
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'hi' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'openai-sig' },
            'openai',
          ),
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: responsesSig },
            'openai-responses',
          ),
          { text: 'answer' },
        ],
      },
      { role: 'user', parts: [{ text: 'next' }] },
    ];

    const result = converter.convertLlmRequestToAnthropic(
      { model: 'claude-opus-4-6', contents },
      { dropUnsignedAssistantThinking: true },
    );
    expect(result.messages[1]?.content).toEqual([
      { type: 'text', text: 'answer' },
    ]);
    expect(JSON.stringify(result.messages)).not.toContain('partMetadata');
  });

  it('preserves tagged Anthropic signatures and legacy untagged opaque signatures byte-exact', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'first' }] },
      {
        role: 'model',
        parts: [
          {
            text: 'legacy thinking',
            thought: true,
            thoughtSignature: 'legacy-ant-sig',
          },
          { text: 'first reply' },
        ],
      },
      { role: 'user', parts: [{ text: 'second' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'ant-latest-sig' },
            'anthropic',
          ),
          { text: 'second reply' },
        ],
      },
      { role: 'user', parts: [{ text: 'third' }] },
    ];

    const result = converter.convertLlmRequestToAnthropic(
      { model: 'claude-opus-4-6', contents },
      { dropUnsignedAssistantThinking: true },
    );
    expect(result.messages[1]?.content).toEqual([
      {
        type: 'thinking',
        thinking: 'legacy thinking',
        signature: 'legacy-ant-sig',
      },
      { type: 'text', text: 'first reply' },
    ]);
    expect(result.messages[3]?.content).toEqual([
      { type: 'thinking', thinking: '', signature: 'ant-latest-sig' },
      { type: 'text', text: 'second reply' },
    ]);
    expect(JSON.stringify(result.messages)).not.toContain('partMetadata');
  });
});
