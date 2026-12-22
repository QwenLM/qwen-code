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

  async function sendRequest(
    overrides: Partial<ContentGeneratorConfig>,
  ): Promise<Record<string, unknown>> {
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
    } as GenerateContentParameters);
    return createImpl.mock.calls.at(-1)?.[0] as Record<string, unknown>;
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

  it.each([NATIVE, undefined])(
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
