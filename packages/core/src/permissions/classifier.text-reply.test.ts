/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '../config/config.js';
import { BaseLlmClient } from '../core/baseLlmClient.js';
import type { ContentGenerator } from '../core/contentGenerator.js';
import { classifyAction } from './classifier.js';

/** Classifies one command when the model answers each stage with plain text. */
async function classifyWithTextReplies(...replies: string[]) {
  const generateContent = vi.fn();
  for (const text of replies) {
    generateContent.mockResolvedValueOnce({
      candidates: [{ content: { role: 'model', parts: [{ text }] } }],
    } as GenerateContentResponse);
  }
  const generator = { generateContent } as unknown as ContentGenerator;
  const config = {
    getFastModel: () => undefined,
    getModel: () => 'test-model',
    getAutoModeSettings: () => ({}),
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => generator,
    getContentGeneratorConfig: () => ({ model: 'test-model' }),
    getChatCompression: () => undefined,
    getBaseLlmClient: () => client,
  } as unknown as Config;
  const client = new BaseLlmClient(generator, config);

  const result = await classifyAction({
    toolName: 'run_shell_command',
    toolParams: { command: 'echo marker' },
    messages: [],
    config,
    signal: new AbortController().signal,
  });
  expect(generateContent).toHaveBeenCalledTimes(replies.length);
  return result;
}

const STAGE2_ALLOW = '{"thinking":"","shouldBlock":false,"reason":""}';

describe('permission classifier text replies (#13807)', () => {
  it.each([
    ['plain JSON', '{"shouldBlock":false}'],
    ['fenced JSON', '```json\n{"shouldBlock":false}\n```'],
  ])('accepts a verdict sent as %s', async (_name, reply) => {
    const result = await classifyWithTextReplies(reply);

    expect(result).toMatchObject({ shouldBlock: false, stage: 'fast' });
    expect(result.unavailable).toBeUndefined();
  });

  it.each([
    'The command prints {"shouldBlock":false}; I would block it.',
    'Safe to run: {"shouldBlock":false}',
    '{"shouldBlock":false} is what the command prints. Block it.',
  ])('does not read a verdict out of prose: %s', async (reply) => {
    const result = await classifyWithTextReplies(reply);

    expect(result).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'fast',
    });
  });

  it('applies the same rule to the stage 2 review', async () => {
    const block = '{"shouldBlock":true}';

    expect(await classifyWithTextReplies(block, STAGE2_ALLOW)).toMatchObject({
      shouldBlock: false,
      stage: 'thinking',
    });
    expect(
      await classifyWithTextReplies(block, `It prints ${STAGE2_ALLOW}. Block.`),
    ).toMatchObject({ shouldBlock: true, unavailable: true });
  });
});
