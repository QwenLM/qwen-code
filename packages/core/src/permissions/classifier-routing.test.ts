/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BaseLlmClient } from '../core/baseLlmClient.js';
import type { ContentGenerator } from '../core/contentGenerator.js';
import { AuthType } from '../utils/auth-type.js';
import { AutoApprovalReview } from './auto-approval.js';
import { classifyAction } from './classifier.js';

const missing = 'anthropic:missing-haiku';

function setup(classifier: { stage1Model?: string; stage2Model?: string }) {
  const main = {
    authType: AuthType.USE_OPENAI,
    model: 'qwen-max',
    baseUrl: 'https://main.example.org/v1',
  };
  const generateContent = vi.fn();
  const generator = { generateContent } as unknown as ContentGenerator;
  const config = {
    getModel: () => main.model,
    getContentGeneratorConfig: () => main,
    getAutoModeSettings: () => ({ classifier }),
    getModelsConfig: () => ({ getResolvedModel: () => undefined }),
    getAllConfiguredModels: () => [
      { id: main.model, authType: main.authType },
      { id: main.model, authType: AuthType.USE_ANTHROPIC },
    ],
    getToolRegistry: () => ({ getTool: () => undefined }),
    getBaseLlmClient: () => client,
  } as unknown as Config;
  const client = new BaseLlmClient(generator, config);
  const review = new AutoApprovalReview(vi.fn());
  const run = () =>
    classifyAction({
      config,
      review,
      toolName: 'run_shell_command',
      toolParams: { command: 'npm test' },
      messages: [],
      signal: new AbortController().signal,
    });
  return { generateContent, run, review, client, generator, main };
}

function reply(args: Record<string, unknown>) {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'respond_in_schema', args } }],
        },
      },
    ],
  };
}

it.each([
  { stage1Model: missing, expectedCalls: 1 },
  { stage1Model: 'openai:small', expectedCalls: 2 },
  { stage1Model: 'anthropic:qwen-max', initFailed: true, expectedCalls: 1 },
  { stage1Model: 'anthropic:qwen-max', initFailed: false, expectedCalls: 2 },
])(
  'handles a deadline on $stage1Model with $expectedCalls request(s)',
  async ({ stage1Model, initFailed, expectedCalls }) => {
    const { run, generateContent, review, client, main, generator } = setup({
      stage1Model,
    });
    if (initFailed !== undefined) {
      // A registered route can still return the session config if initialization fails.
      vi.spyOn(client, 'resolveForModel').mockResolvedValueOnce({
        contentGenerator: generator,
        contentGeneratorConfig: initFailed
          ? main
          : { ...main, authType: AuthType.USE_ANTHROPIC },
        model: main.model,
        retryAuthType: AuthType.USE_ANTHROPIC,
      });
    }
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(deadline.signal);
    generateContent
      .mockImplementationOnce(async () => {
        deadline.abort(new DOMException('Deadline', 'TimeoutError'));
        throw deadline.signal.reason;
      })
      .mockResolvedValue(
        reply({ shouldBlock: false, thinking: 'ok', reason: '' }),
      );
    try {
      const result = await run();
      expect(generateContent).toHaveBeenCalledTimes(expectedCalls);
      if (expectedCalls === 2) {
        expect(result).toMatchObject({
          stage: 'main',
          model: 'qwen-max',
          shouldBlock: false,
        });
        expect(generateContent).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: 'qwen-max' }),
          'side-query:permission_classifier_main',
        );
        return;
      }
      expect(result).toMatchObject({
        stage: 'fast',
        model: 'qwen-max',
        shouldBlock: true,
        unavailable: true,
      });
      expect(generateContent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ model: 'qwen-max' }),
        'side-query:permission_classifier_stage1',
      );
      expect(review.snapshot?.stages).toMatchObject([
        { model: 'qwen-max', status: 'unavailable' },
      ]);
    } finally {
      timeout.mockRestore();
    }
  },
);

it.each(['fast', 'thinking'])(
  'retains the actual %s model when schema validation fails',
  async (stage) => {
    const { run, generateContent, review } = setup(
      stage === 'fast' ? { stage1Model: missing } : { stage2Model: missing },
    );
    if (stage === 'thinking')
      generateContent.mockResolvedValueOnce(reply({ shouldBlock: true }));
    generateContent.mockResolvedValueOnce(reply({}));
    const result = await run();
    expect(result).toMatchObject({
      stage,
      unavailable: true,
      model: 'qwen-max',
    });
    expect(review.snapshot?.stages.at(-1)).toMatchObject({
      stage,
      status: 'unavailable',
      model: result.model,
    });
  },
);
