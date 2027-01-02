/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  runWithAgentChat,
  runWithAgentContext,
} from '../agents/runtime/agent-context.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Content } from '@google/genai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import { AdvisorTool, ADVISOR_SYSTEM_INSTRUCTION } from './advisor.js';
import { ToolNames } from './tool-names.js';
import { Kind } from './tools.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

const mockRunForkedAgent = vi.hoisted(() => vi.fn());

vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: mockRunForkedAgent,
}));

const review = {
  verdict: 'The approach is sound.',
  risks: 'Retries are not covered.',
  missingEvidence: 'No failing test output was shown.',
  recommendation: 'Add one focused regression test.',
};

// A runForkedAgent result from the advisor model.
function forked(
  text: string,
  jsonResult: unknown,
  usage = { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0 },
) {
  return { text, jsonResult, usage, model: 'advisor-model' };
}

function makeConfig(
  history?: Content[],
  dispatchedInstruction?: string,
): Config {
  return {
    getModel: () => 'executor-model',
    getAdvisorModel: () => 'advisor-model',
    tryConsumeAdvisorUse: () => true,
    getContentGeneratorConfig: () => undefined,
    getFastModel: () => undefined,
    getAllConfiguredModels: () => [],
    getGeminiClient: () => ({
      getChat: () => ({
        ...(dispatchedInstruction !== undefined && {
          getDispatchedGenerationConfig: () => ({
            systemInstruction: dispatchedInstruction,
          }),
        }),
        getGenerationConfig: () => ({
          systemInstruction: { parts: [{ text: 'executor system' }] },
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
        }),
        getHistory: () =>
          history ??
          ([
            { role: 'user', parts: [{ text: 'fix the bug' }] },
            content(
              'model',
              fnCall('read_file', { path: 'package.json' }, 'read-1'),
            ),
            content(
              'user',
              fnResponse(
                'read_file',
                { output: '{"name":"qwen-code"}' },
                'read-1',
              ),
            ),
            content(
              'model',
              { text: 'I inspected the package.' },
              { text: 'hidden reasoning', thought: true },
              {
                inlineData: { mimeType: 'image/png', data: 'raw-bytes' },
              },
              fnCall(ToolNames.ADVISOR, {}),
              { text: 'text after the call must not be forwarded' },
            ),
          ] as Content[]),
      }),
    }),
  } as unknown as Config;
}

const run = (config = makeConfig()) =>
  new AdvisorTool(config).build({}).execute(new AbortController().signal);

// The JSON user message of the first runForkedAgent call.
const forkedInput = () =>
  JSON.parse(mockRunForkedAgent.mock.calls[0][0].userMessage) as Record<
    string,
    unknown
  >;

describe('AdvisorTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunForkedAgent.mockResolvedValue(forked(review.recommendation, review));
  });

  it.each(['https://advisor.example/v1', ''])(
    'forwards the selected registry endpoint %s',
    async (endpoint) => {
      const config = makeConfig();
      config.getAdvisorModel = () => `openai:advisor-model\0${endpoint}`;
      const tool = new AdvisorTool(config).build({});
      const result = await tool.execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(tool.getDescription()).toBe('openai:advisor-model');
      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: `openai:advisor-model\0${endpoint}`,
        }),
      );
    },
  );

  it('takes the transcript before a deferred Advisor invocation', async () => {
    const result = await run(
      makeConfig([
        { role: 'user', parts: [{ text: 'fix the bug' }] },
        content(
          'model',
          { text: 'I inspected the package.' },
          fnCall(ToolNames.TOOL_CALL, { name: 'Advisor', arguments: {} }),
          { text: 'after consultation' },
        ),
      ]),
    );
    expect(result.error).toBeUndefined();
    expect(forkedInput()['transcript']).toEqual([
      { role: 'user', parts: [{ text: 'fix the bug' }] },
      { role: 'model', parts: [{ text: 'I inspected the package.' }] },
    ]);
  });

  it('reports the dispatched executor instruction after a temporary model request', async () => {
    await run(makeConfig(undefined, 'temporary model instruction'));
    expect(forkedInput()['executorSystemInstruction']).toBe(
      'temporary model instruction',
    );
  });

  it('declares an empty, no-permission tool contract', async () => {
    const tool = new AdvisorTool(makeConfig());

    expect(tool.name).toBe(ToolNames.ADVISOR);
    expect(tool.kind).toBe(Kind.Think);
    expect(tool.schema.parametersJsonSchema).toMatchObject({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    await expect(tool.build({}).getDefaultPermission()).resolves.toBe('allow');
    expect(() => tool.build({ extra: true } as never)).toThrow();
  });

  it('keeps tool evidence without exposing internal signature metadata', async () => {
    mockRunForkedAgent.mockResolvedValueOnce(forked('ok', undefined));
    await run(
      makeConfig([
        content('model', {
          ...fnCall('read_file', { path: 'a.ts' }, 'c1'),
          thoughtSignature: 'opaque',
          partMetadata: { 'qwen-code:thought-signature-origin': 'gemini' },
        }),
        content('user', fnResponse('read_file', { output: 'ok' }, 'c1')),
        content('model', fnCall(ToolNames.ADVISOR, {})),
      ]),
    );
    expect(forkedInput()['transcript']).toEqual([
      content('model', fnCall('read_file', { path: 'a.ts' }, 'c1')),
      content('user', fnResponse('read_file', { output: 'ok' }, 'c1')),
    ]);
  });

  it('uses the configured model with full sanitized evidence and no tools', async () => {
    let source: string | undefined;
    mockRunForkedAgent.mockImplementationOnce(async () => {
      source = subagentNameContext.getStore();
      return forked(review.recommendation, review);
    });
    const signal = new AbortController().signal;
    const config = makeConfig();

    const result = await new AdvisorTool(config).build({}).execute(signal);

    expect(source).toBe('advisor');
    expect(mockRunForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        model: 'advisor-model',
        abortSignal: signal,
        disableModelFallbacks: true,
        cacheSafeParams: {
          generationConfig: {
            systemInstruction: ADVISOR_SYSTEM_INSTRUCTION,
          },
          history: [],
          model: 'executor-model',
          version: 0,
        },
      }),
    );
    const input = forkedInput();
    expect(input['executorSystemInstruction']).toEqual({
      parts: [{ text: 'executor system' }],
    });
    expect(JSON.stringify(input['executorToolDeclarations'])).toContain(
      'read_file',
    );
    const transcript = JSON.stringify(input['transcript']);
    expect(transcript).toContain('fix the bug');
    expect(transcript).toContain('functionCall');
    expect(transcript).toContain('functionResponse');
    expect(transcript).toContain('I inspected the package.');
    expect(transcript).toContain('<binary omitted>');
    expect(transcript).not.toContain('hidden reasoning');
    expect(transcript).not.toContain('text after the call');
    expect(transcript).not.toContain('"name":"advisor"');
    expect(result).toEqual({
      llmContent: expect.stringContaining(review.recommendation),
      returnDisplay: {
        type: 'advisor_advice',
        model: 'advisor-model',
        text: review.recommendation,
      },
    });
    expect(String(result.llmContent)).toContain('does not grant permission');
    expect(mockRunForkedAgent.mock.calls[0][0].jsonSchema).toBeUndefined();
  });

  it('returns provider and empty-response failures to the executor without throwing', async () => {
    mockRunForkedAgent.mockRejectedValueOnce(new Error('provider unavailable'));
    const tool = new AdvisorTool(makeConfig());

    const providerFailure = await tool
      .build({})
      .execute(new AbortController().signal);
    expect(providerFailure.error?.message).toBe('provider unavailable');
    expect(providerFailure.llmContent).toContain('Continue the task');

    mockRunForkedAgent.mockResolvedValueOnce(
      forked('   ', {}, { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 }),
    );
    const schemaFailure = await tool
      .build({})
      .execute(new AbortController().signal);
    expect(schemaFailure.error?.message).toContain('no readable guidance');
  });

  it('does not fall back to the executor when the Advisor model no longer resolves', async () => {
    const config = {
      ...makeConfig(),
      getAdvisorModel: () => 'fast',
    } as Config;

    const result = await run(config);

    expect(mockRunForkedAgent).not.toHaveBeenCalled();
    expect(result.error?.message).toBe('Advisor model is no longer available.');
  });

  it('keeps free-form advice without requiring review fields', async () => {
    const advice =
      '## Next step\nInspect the failing request, then revise the hypothesis.';
    mockRunForkedAgent.mockResolvedValueOnce({
      text: advice,
      model: 'advisor-model',
    });
    const result = await new AdvisorTool(makeConfig())
      .build({})
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toEqual({
      type: 'advisor_advice',
      model: 'advisor-model',
      text: advice,
    });
  });

  it('returns the usage limit without issuing another request', async () => {
    const config = makeConfig();
    config.tryConsumeAdvisorUse = () => false;
    const result = await new AdvisorTool(config)
      .build({})
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('usage limit reached');
    expect(result.llmContent).toContain('Continue the task');
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  it('uses the active subagent conversation and fails closed without it', async () => {
    const config = makeConfig();
    const child = makeConfig([
      { role: 'user', parts: [{ text: 'child-only evidence' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'advisor', args: {} } }],
      },
    ])
      .getGeminiClient()
      .getChat() as LlmChat;
    await runWithAgentContext('child', () =>
      runWithAgentChat(child, () =>
        new AdvisorTool(config).build({}).execute(new AbortController().signal),
      ),
    );
    const input = mockRunForkedAgent.mock.calls[0][0].userMessage;
    expect(input).toContain('child-only evidence');
    expect(input).not.toContain('fix the bug');
    mockRunForkedAgent.mockClear();
    const missing = await runWithAgentContext('child', () =>
      runWithAgentChat(undefined, () =>
        new AdvisorTool(config).build({}).execute(new AbortController().signal),
      ),
    );
    expect(missing.error?.message).toContain(
      'no conversation for the active agent',
    );
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  it('propagates cancellation', async () => {
    const controller = new AbortController();
    const abortError = new Error('cancelled');
    mockRunForkedAgent.mockImplementationOnce(() => {
      controller.abort(abortError);
      return Promise.reject(abortError);
    });

    await expect(
      new AdvisorTool(makeConfig()).build({}).execute(controller.signal),
    ).rejects.toBe(abortError);
  });
});
