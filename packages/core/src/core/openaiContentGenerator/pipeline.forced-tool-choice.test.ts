/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import { FunctionCallingConfigMode, Type } from '@google/genai';
import type { Config } from '../../config/config.js';
import { AuthType } from '../contentGenerator.js';
import { ContentGenerationPipeline } from './pipeline.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

const mockPipelineDebug = vi.hoisted(() => vi.fn());

vi.mock('../../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'OPENAI_PIPELINE'
        ? { ...logger, debug: mockPipelineDebug }
        : logger;
    },
  };
});

const DASHSCOPE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/** Sends a side query carrying the respond_in_schema tool; returns the body. */
async function sendSideQuery(
  endpoint: {
    baseUrl: string;
    model: string;
    supportsForcedToolChoice?: boolean;
  },
  mode = FunctionCallingConfigMode.ANY,
) {
  const create = vi.fn().mockResolvedValue({
    id: 'r',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  });
  const client = {
    baseURL: endpoint.baseUrl,
    chat: { completions: { create } },
  } as unknown as OpenAI;
  const pipeline = new ContentGenerationPipeline({
    cliConfig: {} as Config,
    provider: {
      buildClient: () => client,
      buildRequest: (request) => request,
      buildHeaders: () => ({}),
      getDefaultGenerationConfig: () => ({}),
    } as OpenAICompatibleProvider,
    contentGeneratorConfig: { authType: AuthType.USE_OPENAI, ...endpoint },
    errorHandler: {
      handle: (error: unknown) => {
        throw error;
      },
      shouldSuppressErrorLogging: () => false,
    },
  });

  await pipeline.execute(
    {
      model: endpoint.model,
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      config: {
        thinkingConfig: { includeThoughts: true },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'respond_in_schema',
                parameters: { type: Type.OBJECT, properties: {} },
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode } },
      },
    },
    'side-query:permissions-classifier',
  );
  return create.mock.calls[0][0];
}

const optOutLogs = () =>
  mockPipelineDebug.mock.calls.filter(([message]) =>
    String(message).includes('supportsForcedToolChoice=false'),
  );

describe('ContentGenerationPipeline forced tool choice (#13807)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { baseUrl: DASHSCOPE_URL, model: 'qwen3.7-max' },
    // Not DashScope and not qwen: the guard must not depend on the provider.
    { baseUrl: 'http://localhost:1976/v1', model: 'system' },
  ])(
    'omits required but keeps the tool when $model at $baseUrl opts out',
    async (endpoint) => {
      const body = await sendSideQuery({
        ...endpoint,
        supportsForcedToolChoice: false,
      });

      expect(body).not.toHaveProperty('tool_choice');
      expect(body.tools).toEqual([
        expect.objectContaining({
          function: expect.objectContaining({ name: 'respond_in_schema' }),
        }),
      ]);
      expect(optOutLogs()).toEqual([
        [
          expect.stringContaining('omitting tool_choice="required"'),
          { model: endpoint.model },
        ],
      ]);
    },
  );

  it.each([true, undefined])(
    'forces the tool when supportsForcedToolChoice is %s',
    async (supportsForcedToolChoice) => {
      const body = await sendSideQuery({
        baseUrl: DASHSCOPE_URL,
        model: 'qwen3.7-max',
        supportsForcedToolChoice,
      });

      expect(body.tool_choice).toBe('required');
      expect(optOutLogs()).toEqual([]);
    },
  );

  it('keeps tool_choice none when the model opts out', async () => {
    // The opt-out targets forced selection (`required`) only.
    const body = await sendSideQuery(
      {
        baseUrl: DASHSCOPE_URL,
        model: 'qwen3.7-max',
        supportsForcedToolChoice: false,
      },
      FunctionCallingConfigMode.NONE,
    );

    expect(body.tool_choice).toBe('none');
  });
});
