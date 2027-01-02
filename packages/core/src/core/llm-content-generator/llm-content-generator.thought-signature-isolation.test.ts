/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  Content,
  GenerateContentParameters,
  GenerateContentResponse,
  Part,
} from '@google/genai';
import { LlmContentGenerator } from './llm-content-generator.js';
import {
  content,
  fnCall,
  fnResponse,
  userText,
} from '../../test-utils/model-fixtures.js';
import { AuthType, type ContentGeneratorConfig } from '../contentGenerator.js';
import {
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
  withThoughtSignatureOrigin,
} from '../../utils/thoughtUtils.js';

function makeGenerator(contentGeneratorConfig?: ContentGeneratorConfig) {
  const generator = new LlmContentGenerator(
    { apiKey: 'test-key' },
    contentGeneratorConfig,
  );
  const models = (
    generator as unknown as {
      models: {
        generateContent: (
          req: GenerateContentParameters,
        ) => Promise<GenerateContentResponse>;
        generateContentStream: (
          req: GenerateContentParameters,
        ) => Promise<AsyncGenerator<GenerateContentResponse>>;
      };
    }
  ).models;
  const generateContent = vi
    .spyOn(models, 'generateContent')
    .mockResolvedValue({
      candidates: [],
    } as unknown as GenerateContentResponse);
  const generateContentStream = vi.spyOn(models, 'generateContentStream');
  return { generator, generateContent, generateContentStream };
}

describe('LlmContentGenerator thoughtSignature origin isolation', () => {
  const responsesPayload = JSON.stringify({
    id: 'rs_1',
    encrypted_content: 'gAAAAABresponses',
  });

  it('tags Gemini non-streaming responses with gemini origin without mutating original parts', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    const thoughtPart: Part = {
      text: 'planning',
      thought: true,
      thoughtSignature: 'gem-thought-sig',
    };
    const fnPart: Part = {
      functionCall: { id: 'c1', name: 'read_file', args: {} },
      thoughtSignature: 'gem-fn-sig',
    };
    const plainPart: Part = { text: 'done' };
    generateContent.mockResolvedValue({
      candidates: [
        { content: { role: 'model', parts: [thoughtPart, fnPart, plainPart] } },
      ],
    } as GenerateContentResponse);

    const response = await generator.generateContent(
      {
        model: 'gemini-4-neon-xhigh',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      'prompt-1',
    );

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    expect(parts[0]).toEqual({
      ...thoughtPart,
      partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini' },
    });
    expect(parts[1]).toEqual({
      ...fnPart,
      partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini' },
    });
    expect(parts[2]).toEqual(plainPart);
    expect(thoughtPart.partMetadata).toBeUndefined();
    expect(fnPart.partMetadata).toBeUndefined();
  });

  it('tags Gemini streaming response chunks with gemini origin', async () => {
    const { generator, generateContentStream } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    generateContentStream.mockResolvedValue(
      (async function* () {
        yield {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: '',
                    thought: true,
                    thoughtSignature: 'gem-stream-sig',
                  },
                ],
              },
            },
          ],
        } as GenerateContentResponse;
      })(),
    );

    const stream = await generator.generateContentStream(
      {
        model: 'gemini-4-neon-xhigh',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      'prompt-stream',
    );
    const chunks: GenerateContentResponse[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }

    expect(chunks[0]?.candidates?.[0]?.content?.parts?.[0]).toEqual({
      text: '',
      thought: true,
      thoughtSignature: 'gem-stream-sig',
      partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini' },
    });
  });

  it('drops Anthropic empty-text signature blocks and preserves caller history on Anthropic -> Gemini switch', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    const anthropicEmptyThought: Part = withThoughtSignatureOrigin(
      {
        text: '',
        thought: true,
        thoughtSignature: 'EqQBC' + 'a'.repeat(31_964),
      },
      'anthropic',
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'start' }] },
      {
        role: 'model',
        parts: [
          anthropicEmptyThought,
          { functionCall: { id: 't1', name: 'read_file', args: { p: 'a' } } },
        ],
      },
      { role: 'user', parts: [{ text: 'continue' }] },
    ];

    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents: history },
      'prompt-2',
    );

    const sentContents = generateContent.mock.calls[0]?.[0]
      .contents as Content[];
    expect(sentContents[1]?.parts).toEqual([
      { functionCall: { id: 't1', name: 'read_file', args: { p: 'a' } } },
    ]);
    expect(JSON.stringify(sentContents)).not.toContain('partMetadata');
    expect(JSON.stringify(sentContents)).not.toContain('EqQBC');

    // Shared history stays untouched so switching back to Anthropic still replays.
    expect(anthropicEmptyThought.thoughtSignature).toHaveLength(31_969);
    expect(anthropicEmptyThought.partMetadata).toEqual({
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic',
    });
  });

  it('joins user turns separated by only a foreign empty-text thought', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    const loneAnthropicThought: Part = withThoughtSignatureOrigin(
      { text: '', thought: true, thoughtSignature: 'anthropic-lone-sig' },
      'anthropic',
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'turn 1' }] },
      { role: 'model', parts: [loneAnthropicThought] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
    ];

    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents: history },
      'prompt-3',
    );

    const sentContents = generateContent.mock.calls[0]?.[0]
      .contents as Content[];
    expect(sentContents).toEqual([
      { role: 'user', parts: [{ text: 'turn 1' }, { text: 'turn 2' }] },
    ]);
    expect(history[0]?.parts).toEqual([{ text: 'turn 1' }]);
  });

  it.each(['gemini-3.1-pro', 'gemini-4-neon-xhigh', 'gemini-2.5-flash'])(
    'handles imported active tool steps on %s without signing parallel siblings or completed turns',
    async (model) => {
      const { generator, generateContent } = makeGenerator();
      const call = (id: string) => fnCall('read_file', {}, id);
      const result = (id: string) =>
        fnResponse('read_file', { output: 'ok' }, id);
      const imported = withThoughtSignatureOrigin(
        { ...call('a'), thoughtSignature: 'openai-sig' },
        'openai',
      );
      const native = withThoughtSignatureOrigin(
        { ...call('d'), thoughtSignature: 'native-sig' },
        'gemini',
      );
      const contents = [
        userText('previous'),
        content('model', call('old')),
        content('user', result('old')),
        content('model', { text: 'done' }),
        userText('continue'),
        content('model', imported, call('b')),
        content('user', result('a'), result('b')),
        content('model', call('c')),
        content('user', result('c')),
        content('model', native),
        content('user', result('d')),
      ];
      const before = structuredClone(contents);
      await generator.generateContent({ model, contents }, 'switch');
      const sent = generateContent.mock.calls[0]![0].contents as Content[];
      const transfer =
        model === 'gemini-2.5-flash'
          ? {}
          : { thoughtSignature: 'skip_thought_signature_validator' };
      expect(sent[1]?.parts).toEqual([call('old')]);
      expect(sent[5]?.parts).toEqual([
        { ...call('a'), ...transfer },
        call('b'),
      ]);
      expect(sent[7]?.parts).toEqual([{ ...call('c'), ...transfer }]);
      expect(sent[9]?.parts).toEqual([
        { ...call('d'), thoughtSignature: 'native-sig' },
      ]);
      expect(contents).toEqual(before);
    },
  );

  it('keeps a reattachment turn separate from its preceding tool result', async () => {
    const { generator, generateContent } = makeGenerator();
    const contents = [
      userText('read'),
      content('model', fnCall('read_file', {}, 'a')),
      content('user', fnResponse('read_file', { output: 'ok' }, 'a'), {
        text: 'reattached',
        partMetadata: { 'qwen-code:reattach-boundary': true },
      }),
    ];
    await generator.generateContent(
      { model: 'gemini-3-pro', contents },
      'read',
    );
    const sent = generateContent.mock.calls[0]![0].contents as Content[];
    expect(sent).toHaveLength(4);
    expect(sent[3]?.parts).toEqual([{ text: 'reattached' }]);
    expect(sent[1]?.parts?.[0]?.thoughtSignature).toBeUndefined();
  });

  it('drops redundant unsigned empty text parts when joining user turns across a dropped foreign turn', async () => {
    const { generator, generateContent } = makeGenerator();
    const contents: Content[] = [
      userText('first'),
      content(
        'model',
        withThoughtSignatureOrigin(
          { text: '', thought: true, thoughtSignature: 'ant-sig' },
          'anthropic',
        ),
      ),
      { role: 'user', parts: [{ text: '' }] },
    ];
    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents },
      'coalesce-empty',
    );
    const sent = generateContent.mock.calls[0]![0].contents as Content[];
    expect(sent).toEqual([{ role: 'user', parts: [{ text: 'first' }] }]);
  });

  it('does not add the transfer marker to a tool step already followed by a completed model reply', async () => {
    const { generator, generateContent } = makeGenerator();
    const contents: Content[] = [
      userText('read'),
      content('model', fnCall('read_file', {}, 'a')),
      content('user', fnResponse('read_file', { output: 'ok' }, 'a')),
      content('model', { text: 'done' }),
    ];
    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents },
      'completed-turn',
    );
    const sent = generateContent.mock.calls[0]![0].contents as Content[];
    expect(sent[1]?.parts?.[0]?.thoughtSignature).toBeUndefined();
  });

  it('strips Anthropic, OpenAI Chat, and Responses signatures while keeping visible thought text and function calls', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            {
              text: 'Anthropic visible reasoning',
              thought: true,
              thoughtSignature: 'anthropic-sig',
            },
            'anthropic',
          ),
          withThoughtSignatureOrigin(
            {
              thought: true,
              thoughtSignature: responsesPayload,
            },
            'openai-responses',
          ),
          withThoughtSignatureOrigin(
            {
              text: 'Responses visible summary',
              thought: true,
              thoughtSignature: responsesPayload,
            },
            'openai-responses',
          ),
          withThoughtSignatureOrigin(
            {
              functionCall: { id: 'c2', name: 'glob', args: {} },
              thoughtSignature: 'openai-compat-sig',
            },
            'openai',
          ),
        ],
      },
    ];

    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents: history },
      'prompt-4',
    );

    const sentParts = (
      generateContent.mock.calls[0]?.[0].contents as Content[]
    )[0]?.parts;
    expect(sentParts).toEqual([
      { text: 'Anthropic visible reasoning', thought: true },
      { text: 'Responses visible summary', thought: true },
      { functionCall: { id: 'c2', name: 'glob', args: {} } },
    ]);
  });

  it('forwards tagged Gemini signatures and legacy untagged opaque signatures while stripping partMetadata', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'gem-empty-sig' },
            'gemini',
          ),
          withThoughtSignatureOrigin(
            {
              functionCall: { id: 'c3', name: 'read_file', args: {} },
              thoughtSignature: 'gem-fn-sig',
            },
            'gemini',
          ),
          {
            text: 'legacy thinking',
            thought: true,
            thoughtSignature: 'legacy-opaque-sig',
          },
        ],
      },
    ];

    await generator.generateContent(
      { model: 'gemini-4-neon-xhigh', contents: history },
      'prompt-5',
    );

    const sentParts = (
      generateContent.mock.calls[0]?.[0].contents as Content[]
    )[0]?.parts;
    expect(sentParts).toEqual([
      { text: '', thought: true, thoughtSignature: 'gem-empty-sig' },
      {
        functionCall: { id: 'c3', name: 'read_file', args: {} },
        thoughtSignature: 'gem-fn-sig',
      },
      {
        text: 'legacy thinking',
        thought: true,
        thoughtSignature: 'legacy-opaque-sig',
      },
    ]);
  });

  it('resolves built-in Gemini 4 thinkingLevel without cliConfig instead of falling back to THINKING_LEVEL_UNSPECIFIED', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
    });

    await generator.generateContent(
      {
        model: 'gemini-4-neon-xhigh',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      'prompt-thinking',
    );

    expect(generateContent.mock.calls[0]?.[0].config?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    });
  });

  it('sends thinkingLevel XHIGH on gemini-4-neon-xhigh when reasoning effort is xhigh', async () => {
    const { generator, generateContent } = makeGenerator({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
      reasoning: { effort: 'xhigh' },
    });

    await generator.generateContent(
      {
        model: 'gemini-4-neon-xhigh',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      'prompt-xhigh',
    );

    expect(generateContent.mock.calls[0]?.[0].config?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'XHIGH',
    });
  });
});
