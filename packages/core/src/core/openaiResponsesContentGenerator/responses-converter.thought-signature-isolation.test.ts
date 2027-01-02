/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  convertGeminiContentsToResponsesInput,
  convertResponsesEventToGemini,
  ResponsesStreamState,
} from './responses-converter.js';
import {
  DASHSCOPE_RESPONSES_DIALECT,
  OPENAI_RESPONSES_DIALECT,
  resolveResponsesReasoningReplay,
} from './responses-dialect.js';
import {
  isOpenAIReasoningThoughtPart,
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
  withThoughtSignatureOrigin,
} from '../../utils/thoughtUtils.js';

describe('OpenAI Responses thoughtSignature origin isolation', () => {
  const encryptedSig = JSON.stringify({
    id: 'rs_1',
    encrypted_content: 'gAAAAABenc',
  });
  const plaintextSig = JSON.stringify({ id: 'rs_2', plaintext: true });

  it('tags encrypted and unstreamed plaintext reasoning parts with openai-responses while preserving OpenAI marker', () => {
    const encryptedState = new ResponsesStreamState();
    const encRes = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_1',
            summary: [],
            encrypted_content: 'gAAAAABenc',
          },
        },
      },
      'gpt-5',
      encryptedState,
    );
    const encPart = encRes?.candidates?.[0]?.content?.parts?.[0];
    expect(encPart).toEqual({
      thought: true,
      thoughtSignature: encryptedSig,
      partMetadata: {
        [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'openai-responses',
      },
    });

    const plainState = new ResponsesStreamState();
    const plainRes = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_2',
            summary: [],
            content: [{ type: 'reasoning_text', text: 'thought text' }],
          },
        },
      },
      'qwen3-max',
      plainState,
    );
    const plainPart = plainRes?.candidates?.[0]?.content?.parts?.[0];
    expect(plainPart).toEqual({
      thought: true,
      text: 'thought text',
      thoughtSignature: plaintextSig,
      partMetadata: {
        [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'openai-responses',
      },
    });
    expect(isOpenAIReasoningThoughtPart(plainPart!)).toBe(true);
  });

  it('drops empty foreign thoughts and degrades visible foreign thoughts to assistant text on Responses wire', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'ant-empty-sig' },
            'anthropic',
          ),
          withThoughtSignatureOrigin(
            { text: '', thought: true, thoughtSignature: 'gem-empty-sig' },
            'gemini',
          ),
          withThoughtSignatureOrigin(
            {
              text: 'Gemini reasoning',
              thought: true,
              thoughtSignature: 'gem-visible-sig',
            },
            'gemini',
          ),
          { text: 'Final answer' },
        ],
      },
    ];

    const { input } = convertGeminiContentsToResponsesInput(
      { model: 'gpt-5', contents },
      false,
      { dialect: OPENAI_RESPONSES_DIALECT },
    );
    expect(input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(JSON.stringify(input)).not.toContain('partMetadata');
    expect(JSON.stringify(input)).not.toContain('ant-empty-sig');
    expect(JSON.stringify(input)).not.toContain('gem-empty-sig');
    expect(JSON.stringify(input)).toContain('Gemini reasoning');
    expect(JSON.stringify(input)).toContain('Final answer');
  });

  it('rejects a mistagged non-responses origin even when signature has Responses JSON shape', () => {
    const mistagged = {
      thought: true,
      text: 'spoofed',
      thoughtSignature: encryptedSig,
      partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic' },
    };
    expect(
      resolveResponsesReasoningReplay(mistagged, OPENAI_RESPONSES_DIALECT),
    ).toEqual({ mode: 'none' });
    expect(
      resolveResponsesReasoningReplay(mistagged, DASHSCOPE_RESPONSES_DIALECT),
    ).toEqual({ mode: 'none' });
  });

  it('replays tagged openai-responses and legacy untagged Responses signatures without leaking partMetadata', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'hi' }] },
      {
        role: 'model',
        parts: [
          withThoughtSignatureOrigin(
            { thought: true, thoughtSignature: encryptedSig },
            'openai-responses',
          ),
          { text: 'reply 1' },
        ],
      },
      { role: 'user', parts: [{ text: 'next' }] },
      {
        role: 'model',
        parts: [
          { thought: true, thoughtSignature: encryptedSig },
          { text: 'reply 2' },
        ],
      },
    ];

    const { input } = convertGeminiContentsToResponsesInput(
      { model: 'gpt-5', contents },
      false,
      { dialect: OPENAI_RESPONSES_DIALECT },
    );
    const reasoningItems = input.filter((item) => item.type === 'reasoning');
    expect(reasoningItems).toHaveLength(2);
    expect(JSON.stringify(input)).not.toContain('partMetadata');
  });
});
