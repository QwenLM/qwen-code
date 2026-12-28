/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import { SettingsService } from '@qwen-code/resource';
import { createModelSelectionPolicy } from '../../core/model-policy.js';
import { getAutoCompactThreshold } from '../../compression-v2/thresholds.js';
import { withPtlRetry } from '../../compression-v2/ptl-retry.js';
import { makeAssistant, makeUser } from '../../compression-v2/test-helpers.js';
import {
  ENV_AUTOCOMPACT_WINDOW,
  ENV_AUTOCOMPACT_PCT_OVERRIDE,
} from '../../config/brand.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import {
  findUnsupportedModelConfig,
  resolveSelectedModelConfig,
} from '../model/modelConfig.js';
import { OPENAI_CHAT_COMPLETIONS } from '../transport/modelProtocol.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { buildChatCompletionsStreamEvents } from '../transport/impl/chat-completions-factory/response/chatCompletionsStreamRespFactory.js';
import { createCustomModelProvidersFromSettingsTexts } from './customModelProviderFactory.js';
import { ModelProviderManager } from './modelProviderManager.js';

afterEach(() => vi.unstubAllEnvs());

async function setup(
  maxContextTokens = 1_000_000,
  stream: ModelTransport['stream'] = async function* () {},
) {
  const settingsService = new SettingsService();
  const modelTransportManager = new ModelTransportManager([
    { protocol: OPENAI_CHAT_COMPLETIONS, stream },
  ]);
  const userProviders = createCustomModelProvidersFromSettingsTexts(
    [
      JSON.stringify({
        providers: {
          gateway: {
            baseUrl: 'https://gateway.example/v1',
            apiKey: '',
            model: 'custom-model',
            models: [
              {
                model: 'custom-model',
                contextWindow: maxContextTokens,
                maxOutputTokens: 32_000,
              },
            ],
          },
        },
      }),
    ],
    modelTransportManager,
    settingsService,
    'user',
  );
  const manager = new ModelProviderManager({
    userProviders,
    modelTransportManager,
    settingsService,
  });
  const [model] = await manager.listModels();
  manager.setMainModel(model);
  return { manager, model };
}

function chunk(
  delta: ChatCompletionChunk.Choice.Delta,
  finish_reason: 'stop' | null = null,
): ChatCompletionChunk {
  return {
    id: 'chunk',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'custom-model',
    choices: [{ index: 0, delta, finish_reason, logprobs: null }],
  };
}

describe('自定义模型上下文窗口链路', () => {
  it.each([
    [400_000, 200_000, 200_000, true],
    [1_000_000, 200_000, 200_000, true],
    [1_000_000, 400_000, 400_000, true],
    [1_000_000, 1_000_000, 1_000_000, true],
    [1_000_000, undefined, 1_000_000, true],
    [1_000_000, 1_000_001, 1_000_000, false],
    [1_000_000, 0, 1_000_000, false],
    [1_000_000, -1, 1_000_000, false],
    [1_000_000, 400_000.5, 1_000_000, false],
  ])(
    '配置容量 %s、选择 %s 时生效窗口为 %s，可写入偏好：%s',
    async (maximum, requested, expected, writable) => {
      const { model } = await setup(maximum);
      const preferences = { context: { contextWindow: requested } };
      expect(
        resolveSelectedModelConfig(model, preferences).context?.contextWindow,
      ).toBe(expected);
      expect(findUnsupportedModelConfig(model, preferences) === undefined).toBe(
        writable,
      );
    },
  );

  it('SDK 策略选择的 400K 经主请求和压缩选模保留，并按 400K 提前压缩', async () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, undefined);
    vi.stubEnv(ENV_AUTOCOMPACT_PCT_OVERRIDE, undefined);
    const { manager, model } = await setup();
    manager.setSelectionPolicy(
      createModelSelectionPolicy(async () => ({
        parameters: { contextWindow: 400_000 },
      })),
    );
    const request = { sessionId: 'context-window-test', turnIndex: 0 };
    const main = await manager.select({ purpose: 'main', request });
    const compact = await manager.select({
      purpose: 'compact',
      parentSelection: main,
      request,
    });

    for (const selected of [main, compact]) {
      expect(selected.config.context).toMatchObject({
        contextWindow: 400_000,
        maxOutputTokens: 32_000,
      });
      expect(
        getAutoCompactThreshold(
          selected.model,
          selected.config.context?.contextWindow,
        ),
      ).toBeLessThan(400_000);
    }
    expect(model.limits.maxContextTokens).toBe(1_000_000);
    expect(getAutoCompactThreshold(model)).toBeGreaterThan(400_000);
  });

  it('会话偏好选择较小窗口也生效，超过容量的偏好不能写入', async () => {
    const { manager, model } = await setup();
    manager.setModelConfig(model, { context: { contextWindow: 400_000 } });
    expect(
      (await manager.select({ purpose: 'main' })).config.context?.contextWindow,
    ).toBe(400_000);
    expect(() =>
      manager.setModelConfig(model, { context: { contextWindow: 2_000_000 } }),
    ).toThrow('does not support context window');
    expect(manager.getModelConfig(model)?.context?.contextWindow).toBe(400_000);
  });

  it('流内输入超限经 Provider 分类后截短历史重试，保留最新消息和所选窗口', async () => {
    const requests: ModelStreamRequest[] = [];
    const overflow = {
      error: {
        type: 'upstream_error',
        message:
          "Your input exceeds the context window of this model. Please adjust your input and try again. The input exceeds the model's context limit; shorten the context (e.g. /compact in Claude Code).",
      },
    } as unknown as ChatCompletionChunk;
    const { manager } = await setup(1_000_000, (_client, request) => {
      requests.push(request);
      const frames =
        requests.length === 1
          ? [chunk({ role: 'assistant' }), overflow]
          : [chunk({ content: 'summary' }, 'stop')];
      return buildChatCompletionsStreamEvents(
        (async function* () {
          yield* frames;
        })(),
      );
    });
    manager.setSelectionPolicy(
      createModelSelectionPolicy(async () => ({
        parameters: { contextWindow: 400_000 },
      })),
    );
    const resolution = await manager.select({
      purpose: 'compact',
      request: { sessionId: 'context-window-test', turnIndex: 0 },
    });
    const messages = [
      makeUser('old input'),
      makeAssistant([{ type: 'text', text: 'old answer' }]),
      makeUser('latest input'),
    ];
    const onRecovery = vi.fn();
    const result = await withPtlRetry(
      async (history) => {
        const response = await manager.inference({
          resolution,
          prompt: { messages: normalizeMessagesForAPI(history) },
        });
        const completed = await response.completed;
        return completed.blocks
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('');
      },
      messages,
      { onRecovery },
    );

    expect(result).toBe('summary');
    expect(onRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'ready',
        error: expect.objectContaining({ kind: 'prompt_too_long' }),
      }),
    );
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0].prompt)).toContain('old input');
    expect(JSON.stringify(requests[1].prompt)).not.toContain('old input');
    expect(JSON.stringify(requests[1].prompt)).toContain('latest input');
    expect(requests[1].resolution.config.context?.contextWindow).toBe(400_000);
    expect(messages[0].message.content).toBe('old input');
  });
});
