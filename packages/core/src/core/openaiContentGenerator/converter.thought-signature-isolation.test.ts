/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import type { Content } from '@google/genai';
import { OpenAIContentConverter } from './converter.js';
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

describe('OpenAIContentConverter thoughtSignature origin isolation', () => {
  const converter = OpenAIContentConverter;
  const requestContext = {
    model: 'gpt-4o',
    modalities: { image: true, pdf: true, audio: true, video: true },
    startTime: 0,
  };

  it('tags non-streaming OpenAI Chat tool_call thoughtSignature with openai origin', () => {
    const completion = {
      id: 'chatcmpl_1',
      object: 'chat.completion',
      created: 0,
      model: 'gemini-via-openai',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                extra_content: {
                  google: { thought_signature: 'openai-tool-sig' },
                },
              },
            ],
          },
        },
      ],
    } as unknown as OpenAI.Chat.ChatCompletion;

    const parts =
      converter.convertOpenAIResponseToLlm(completion, requestContext)
        .candidates?.[0]?.content?.parts ?? [];
    expect(parts).toEqual([
      {
        functionCall: {
          id: 'call_1',
          name: 'read_file',
          args: { path: 'a.ts' },
        },
        thoughtSignature: 'openai-tool-sig',
        partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'openai' },
      },
    ]);
  });

  it('strips foreign Gemini, Anthropic, and Responses signatures on OpenAI Chat outbound wire', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'run tools' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'ant-empty-sig' },
            'anthropic',
          ),
          withThoughtSignatureOrigin(
            {
              text: 'Visible Anthropic thought',
              thought: true,
              thoughtSignature: 'ant-visible-sig',
            },
            'anthropic',
          ),
          withThoughtSignatureOrigin(
            {
              functionCall: { id: 'call_gem', name: 'read_file', args: {} },
              thoughtSignature: 'gem-native-sig',
            },
            'gemini',
          ),
          withThoughtSignatureOrigin(
            {
              functionCall: { id: 'call_resp', name: 'glob', args: {} },
              thoughtSignature: JSON.stringify({
                id: 'rs_1',
                encrypted_content: 'gAAAAABenc',
              }),
            },
            'openai-responses',
          ),
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_gem',
              name: 'read_file',
              response: { output: 'ok' },
            },
          },
          {
            functionResponse: {
              id: 'call_resp',
              name: 'glob',
              response: { output: 'ok' },
            },
          },
        ],
      },
    ];

    const messages = converter.convertLlmRequestToOpenAI(
      {
        model: 'gpt-4o',
        contents,
      },
      requestContext,
    );
    const assistant = messages[1] as {
      reasoning_content?: string;
      tool_calls?: Array<Record<string, unknown>>;
    };
    expect(assistant.reasoning_content).toBe('Visible Anthropic thought');
    expect(assistant.tool_calls).toHaveLength(2);
    for (const tc of assistant.tool_calls ?? []) {
      expect(tc['thoughtSignature']).toBeUndefined();
      expect(tc['extra_content']).toBeUndefined();
    }
    expect(JSON.stringify(messages)).not.toContain('partMetadata');
    expect(JSON.stringify(messages)).not.toContain('gem-native-sig');
    expect(JSON.stringify(messages)).not.toContain('ant-empty-sig');
  });

  it('handles an active imported tool batch on Gemini via Chat Completions', () => {
    const model = 'google/gemini-3.1-pro-preview';
    const first = withThoughtSignatureOrigin(
      { ...fnCall('read_file', {}, 'a'), thoughtSignature: 'native-gemini' },
      'gemini',
    );
    const messages = converter.convertLlmRequestToOpenAI(
      {
        model,
        contents: [
          userText('read'),
          content('model', first, fnCall('read_file', {}, 'b')),
          content(
            'user',
            fnResponse('read_file', { output: 'ok' }, 'a'),
            fnResponse('read_file', { output: 'ok' }, 'b'),
          ),
        ],
      },
      { ...requestContext, model },
    );
    const assistant = messages.find((message) => message.role === 'assistant');
    expect(assistant?.tool_calls?.[0]).toMatchObject({
      extra_content: {
        google: { thought_signature: 'skip_thought_signature_validator' },
      },
    });
    expect(assistant?.tool_calls?.[1]).not.toHaveProperty('extra_content');
    expect(JSON.stringify(messages)).not.toContain('native-gemini');
  });

  it('does not add the transfer marker to a completed tool batch followed by a final assistant reply', () => {
    const model = 'google/gemini-3.1-pro-preview';
    const messages = converter.convertLlmRequestToOpenAI(
      {
        model,
        contents: [
          userText('read'),
          content('model', fnCall('read_file', {}, 'a')),
          content('user', fnResponse('read_file', { output: 'ok' }, 'a')),
          content('model', { text: 'done' }),
        ],
      },
      { ...requestContext, model },
    );
    const toolAssistant = messages.find(
      (message): message is OpenAI.Chat.ChatCompletionAssistantMessageParam =>
        message.role === 'assistant' && Boolean(message.tool_calls?.length),
    );
    expect(toolAssistant?.tool_calls?.[0]).not.toHaveProperty('extra_content');
  });

  it('replays tagged openai and legacy untagged functionCall signatures without leaking partMetadata', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'run tools' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            {
              functionCall: { id: 'call_tagged', name: 'read_file', args: {} },
              thoughtSignature: 'openai-sig',
            },
            'openai',
          ),
          {
            functionCall: { id: 'call_legacy', name: 'glob', args: {} },
            thoughtSignature: 'legacy-sig',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_tagged',
              name: 'read_file',
              response: { output: 'ok' },
            },
          },
          {
            functionResponse: {
              id: 'call_legacy',
              name: 'glob',
              response: { output: 'ok' },
            },
          },
        ],
      },
    ];

    const messages = converter.convertLlmRequestToOpenAI(
      {
        model: 'gemini-via-openai',
        contents,
      },
      requestContext,
    );
    const assistant = messages[1] as {
      tool_calls?: Array<Record<string, unknown>>;
    };
    expect(assistant.tool_calls?.[0]?.['thoughtSignature']).toBe('openai-sig');
    expect(assistant.tool_calls?.[0]?.['extra_content']).toEqual({
      google: { thought_signature: 'openai-sig' },
    });
    expect(assistant.tool_calls?.[1]?.['thoughtSignature']).toBe('legacy-sig');
    expect(assistant.tool_calls?.[1]?.['extra_content']).toEqual({
      google: { thought_signature: 'legacy-sig' },
    });
    expect(JSON.stringify(messages)).not.toContain('partMetadata');
  });
});
