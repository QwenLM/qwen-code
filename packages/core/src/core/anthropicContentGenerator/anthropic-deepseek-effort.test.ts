/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import type { Config } from '../../config/config.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { AuthType } from '../../utils/auth-type.js';

const mockReportAnthropicRequest = vi.hoisted(() => vi.fn());
const mockReportAnthropicFollowingRequest = vi.hoisted(() => vi.fn());
const mockReportAnthropicResponse = vi.hoisted(() => vi.fn());
const mockReportAnthropicEvent = vi.hoisted(() => vi.fn());

vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportAnthropicRequest: mockReportAnthropicRequest,
  reportAnthropicFollowingRequest: mockReportAnthropicFollowingRequest,
  reportAnthropicResponse: mockReportAnthropicResponse,
  reportAnthropicEvent: mockReportAnthropicEvent,
}));

const createImpl = vi.hoisted(() => vi.fn());

vi.mock('@anthropic-ai/sdk', () => {
  class AnthropicMock {
    messages: { create: (...args: unknown[]) => unknown };

    constructor() {
      this.messages = {
        create: (...args: unknown[]) => createImpl(...args),
      };
    }
  }

  return { default: AnthropicMock };
});

const IDEALAB = 'https://idealab.alibaba-inc.com/api/anthropic';
const OFFICIAL_DEEPSEEK = 'https://api.deepseek.com/anthropic';
const NATIVE = 'https://api.anthropic.com';

describe('AnthropicContentGenerator DeepSeek proxy effort routing', () => {
  let mockConfig: Config;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    const { preloadRuntimeFetchModule } = await import(
      '../../utils/runtimeFetchOptions.js'
    );
    await preloadRuntimeFetchModule();
    mockConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.2.3'),
      getProxy: vi.fn().mockReturnValue(undefined),
      getTelemetryEnabled: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getStaticSystemPrefix: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function sendRequestWithMeta(
    overrides: Partial<ContentGeneratorConfig>,
    requestOverrides: Partial<GenerateContentParameters> = {},
  ): Promise<{
    req: Record<string, unknown>;
    options: Record<string, unknown> | undefined;
  }> {
    const { AnthropicContentGenerator } = await import(
      './anthropicContentGenerator.js'
    );
    const config: ContentGeneratorConfig = {
      authType: AuthType.USE_ANTHROPIC,
      model: 'DeepSeek/deepseek-v4.1-flash',
      baseUrl: IDEALAB,
      apiKey: 'test-key',
      timeout: 10_000,
      maxRetries: 1,
      samplingParams: { max_tokens: 200_000 },
      schemaCompliance: 'auto',
      ...overrides,
    };
    createImpl.mockResolvedValue({
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: config.model,
      content: [{ type: 'text', text: 'ok' }],
    });
    const generator = new AnthropicContentGenerator(config, mockConfig);
    await generator.generateContent({
      model: config.model,
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      ...requestOverrides,
    } as GenerateContentParameters);
    const lastCall = createImpl.mock.calls.at(-1);
    return {
      req: lastCall?.[0] as Record<string, unknown>,
      options: lastCall?.[1] as Record<string, unknown> | undefined,
    };
  }

  async function sendRequest(
    overrides: Partial<ContentGeneratorConfig>,
    requestOverrides: Partial<GenerateContentParameters> = {},
  ): Promise<Record<string, unknown>> {
    return (await sendRequestWithMeta(overrides, requestOverrides)).req;
  }

  it.each([
    ['low', 'low', 16_000],
    ['medium', 'high', 64_000],
    ['high', 'high', 64_000],
    ['xhigh', 'high', 64_000],
    ['max', 'max', 128_000],
  ] as const)(
    'sends %s as effort=%s (budget %d) for DeepSeek/deepseek-v4.1-flash on third-party Anthropic proxies',
    async (effort, expectedEffort, expectedBudget) => {
      const req = await sendRequest({ reasoning: { effort } });
      expect(req).toMatchObject({
        output_config: { effort: expectedEffort },
        thinking: { type: 'enabled', budget_tokens: expectedBudget },
      });
    },
  );

  it('caps thinking.budget_tokens below max_tokens on inferred proxies while preserving output_config.effort', async () => {
    const defaultHigh = await sendRequest({
      samplingParams: undefined,
      reasoning: undefined,
    });
    expect(defaultHigh['max_tokens']).toBe(64_000);
    expect(defaultHigh).toMatchObject({
      output_config: { effort: 'high' },
      thinking: { type: 'enabled', budget_tokens: 63_999 },
    });

    const defaultMax = await sendRequest({
      samplingParams: undefined,
      reasoning: { effort: 'max' },
    });
    expect(defaultMax['max_tokens']).toBe(64_000);
    expect(defaultMax).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 63_999 },
    });

    const smallCap = await sendRequest({
      samplingParams: { max_tokens: 8_192 },
      reasoning: { effort: 'max' },
    });
    expect(smallCap['max_tokens']).toBe(8_192);
    expect(smallCap).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 8_191 },
    });
  });

  it('omits manual thinking and drops output_config when max_tokens caps an inferred proxy budget below 1024', async () => {
    const at1025 = await sendRequest({
      samplingParams: { max_tokens: 1_025 },
      reasoning: { effort: 'max' },
    });
    expect(at1025['max_tokens']).toBe(1_025);
    expect(at1025).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 1_024 },
    });

    const at1024 = await sendRequest({
      samplingParams: { max_tokens: 1_024 },
      reasoning: { effort: 'max' },
    });
    expect(at1024['max_tokens']).toBe(1_024);
    expect(at1024).not.toHaveProperty('thinking');
    expect(at1024).not.toHaveProperty('output_config');

    const requestCapAt1024 = await sendRequest(
      {
        samplingParams: undefined,
        reasoning: { effort: 'max' },
      },
      { config: { maxOutputTokens: 1_024 } },
    );
    expect(requestCapAt1024['max_tokens']).toBe(1_024);
    expect(requestCapAt1024).not.toHaveProperty('thinking');
    expect(requestCapAt1024).not.toHaveProperty('output_config');

    const requestCapAt1025 = await sendRequest(
      {
        samplingParams: undefined,
        reasoning: { effort: 'max' },
      },
      { config: { maxOutputTokens: 1_025 } },
    );
    expect(requestCapAt1025['max_tokens']).toBe(1_025);
    expect(requestCapAt1025).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 1_024 },
    });
  });

  it('sends thinking={type:disabled} without beta headers when OpenRouter Anthropic Messages disables thinking', async () => {
    const configOff = await sendRequestWithMeta(
      {
        authType: AuthType.USE_ANTHROPIC,
        model: 'deepseek/deepseek-v4-flash-0731',
        baseUrl: 'https://openrouter.ai/api',
        reasoning: false,
      },
      {},
    );
    expect(configOff.req).toMatchObject({ thinking: { type: 'disabled' } });
    expect(configOff.req['output_config']).toBeUndefined();
    expect(
      (configOff.options?.['headers'] as Record<string, string> | undefined)?.[
        'anthropic-beta'
      ],
    ).toBeUndefined();

    const perRequestOff = await sendRequestWithMeta(
      {
        authType: AuthType.USE_ANTHROPIC,
        model: 'deepseek/deepseek-v4-flash-0731',
        baseUrl: 'https://openrouter.ai/api',
        reasoning: { effort: 'max' },
      },
      { config: { thinkingConfig: { includeThoughts: false } } },
    );
    expect(perRequestOff.req).toMatchObject({
      thinking: { type: 'disabled' },
    });
    expect(perRequestOff.req['output_config']).toBeUndefined();

    const enabled = await sendRequest({
      authType: AuthType.USE_ANTHROPIC,
      model: 'DeepSeek/deepseek-v4.1-flash',
      baseUrl: 'https://openrouter.ai/api',
      reasoning: { effort: 'max' },
    });
    expect(enabled).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 128_000 },
    });
  });

  it('supports :free variant slugs on OpenRouter Anthropic Messages for disabled thinking and clamp fallback', async () => {
    const model = 'deepseek/deepseek-v4.1-flash:free';
    const baseUrl = 'https://openrouter.ai/api';

    const configOff = await sendRequestWithMeta(
      {
        authType: AuthType.USE_ANTHROPIC,
        model,
        baseUrl,
        reasoning: false,
      },
      {},
    );
    expect(configOff.req).toMatchObject({ thinking: { type: 'disabled' } });
    expect(configOff.req['output_config']).toBeUndefined();

    const perRequestOff = await sendRequestWithMeta(
      {
        authType: AuthType.USE_ANTHROPIC,
        model,
        baseUrl,
        reasoning: { effort: 'max' },
      },
      { config: { thinkingConfig: { includeThoughts: false } } },
    );
    expect(perRequestOff.req).toMatchObject({
      thinking: { type: 'disabled' },
    });
    expect(perRequestOff.req['output_config']).toBeUndefined();

    const clampDropped = await sendRequest({
      authType: AuthType.USE_ANTHROPIC,
      model,
      baseUrl,
      samplingParams: { max_tokens: 1_024 },
      reasoning: { effort: 'max' },
    });
    expect(clampDropped).toMatchObject({ thinking: { type: 'disabled' } });
    expect(clampDropped['output_config']).toBeUndefined();

    const enabled = await sendRequest({
      authType: AuthType.USE_ANTHROPIC,
      model,
      baseUrl,
      reasoning: { effort: 'max' },
    });
    expect(enabled).toMatchObject({
      output_config: { effort: 'max' },
      thinking: { type: 'enabled', budget_tokens: 128_000 },
    });
  });

  it('does not send thinking={type:disabled} on OpenRouter Anthropic Messages when thinkingMandatory is true', async () => {
    const perRequestOff = await sendRequest(
      {
        authType: AuthType.USE_ANTHROPIC,
        model: 'deepseek/deepseek-v4-flash-0731',
        baseUrl: 'https://openrouter.ai/api',
        thinkingMandatory: true,
        reasoning: { effort: 'max' },
      },
      { config: { thinkingConfig: { includeThoughts: false } } },
    );
    expect(perRequestOff['thinking']).toBeUndefined();
    expect(perRequestOff['output_config']).toBeUndefined();
  });

  it('defaults to high and omits thinking/output_config when disabled on proxy DeepSeek', async () => {
    const defaultReq = await sendRequest({ reasoning: undefined });
    expect(defaultReq).toMatchObject({
      output_config: { effort: 'high' },
      thinking: { type: 'enabled', budget_tokens: 64_000 },
    });

    const disabledReq = await sendRequest({ reasoning: false });
    expect(disabledReq['output_config']).toBeUndefined();
    expect(disabledReq['thinking']).toBeUndefined();
  });

  it.each(['deepseek-flash', 'deepseek-v4-pro'] as const)(
    'explicitly sends thinking={type:disabled} without beta headers when %s disables thinking on official DeepSeek Anthropic',
    async (model) => {
      const thoughtHistory = [
        { role: 'user', parts: [{ text: 'hi' }] },
        {
          role: 'model',
          parts: [
            { text: 'internal reasoning', thought: true },
            { text: 'answer' },
          ],
        },
        { role: 'user', parts: [{ text: 'next' }] },
      ];
      const configOff = await sendRequestWithMeta(
        {
          model,
          baseUrl: OFFICIAL_DEEPSEEK,
          reasoning: false,
        },
        { contents: thoughtHistory },
      );
      expect(configOff.req).toMatchObject({
        thinking: { type: 'disabled' },
      });
      expect(configOff.req['output_config']).toBeUndefined();
      expect(
        (
          configOff.options?.['headers'] as Record<string, string> | undefined
        )?.['anthropic-beta'],
      ).toBeUndefined();
      expect(
        (configOff.req['messages'] as Array<Record<string, unknown>>)[1],
      ).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
      });

      const perRequestOff = await sendRequestWithMeta(
        {
          model,
          baseUrl: OFFICIAL_DEEPSEEK,
          reasoning: { effort: 'max' },
        },
        {
          contents: thoughtHistory,
          config: { thinkingConfig: { includeThoughts: false } },
        },
      );
      expect(perRequestOff.req).toMatchObject({
        thinking: { type: 'disabled' },
      });
      expect(perRequestOff.req['output_config']).toBeUndefined();
    },
  );

  it('does not send thinking={type:disabled} when thinkingMandatory is true on official DeepSeek Anthropic', async () => {
    const configOff = await sendRequest({
      model: 'deepseek-v4-pro',
      baseUrl: OFFICIAL_DEEPSEEK,
      thinkingMandatory: true,
      reasoning: false,
    });
    expect(configOff).toMatchObject({
      thinking: { type: 'enabled' },
      output_config: { effort: 'high' },
    });

    const perRequestOff = await sendRequest(
      {
        model: 'deepseek-v4-pro',
        baseUrl: OFFICIAL_DEEPSEEK,
        thinkingMandatory: true,
        reasoning: { effort: 'max' },
      },
      { config: { thinkingConfig: { includeThoughts: false } } },
    );
    expect(perRequestOff['thinking']).toBeUndefined();
    expect(perRequestOff['output_config']).toBeUndefined();
  });

  it.each([
    NATIVE,
    'https://api.anthropic.com.',
    'https://anthropic.com',
    'https://anthropic.com.',
    undefined,
  ])(
    'still clamps max to high on native Anthropic (%s) even for DeepSeek/deepseek-v4.1-flash',
    async (baseUrl) => {
      const req = await sendRequest({
        baseUrl,
        reasoning: { effort: 'max' },
      });
      expect(req).toMatchObject({
        output_config: { effort: 'high' },
        thinking: { type: 'enabled', budget_tokens: 64_000 },
      });
    },
  );
});
