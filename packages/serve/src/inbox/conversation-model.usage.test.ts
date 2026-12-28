/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cm from './conversation-model.js';
import { sig } from './inbox-fixtures.test-helper.js';

const mkRoute = (
  protocol: cm.InboxModelProtocol,
  model: string,
): cm.InboxModelRoute => ({
  id: `${model}(${protocol})`,
  label: model,
  model,
  protocol,
  registryRouteKey: `${protocol}/${model}`,
  endpoint: `https://${protocol}.example/endpoint`,
  apiKey: `key-${protocol}`,
});

const replies = {
  openai: {
    choices: [
      {
        finish_reason: 'stop',
        message: { role: 'assistant', content: 'ok' },
      },
    ],
  },
  anthropic: {
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'ok' }],
  },
  gemini: {
    candidates: [
      { finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } },
    ],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('completeInboxDecisionWithUsage token accounting', () => {
  it.each([
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        cachedContentTokenCount: 3,
      },
      { inputTokens: 20, outputTokens: 9, cacheReadTokens: 3 },
    ],
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 29,
      },
      { inputTokens: 20, outputTokens: 9 },
    ],
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 24,
      },
      { inputTokens: 20, outputTokens: 4 },
    ],
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 0,
      },
      { inputTokens: 20, outputTokens: 9 },
    ],
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 15,
      },
      { inputTokens: 20, outputTokens: 9 },
    ],
    [
      {
        promptTokenCount: 20,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 1000,
      },
      { inputTokens: 20, outputTokens: 9 },
    ],
    [
      { promptTokenCount: 20, totalTokenCount: 29 },
      { inputTokens: 20, outputTokens: 9 },
    ],
    [{ promptTokenCount: 0, totalTokenCount: 1000 }, { inputTokens: 0 }],
    [
      {
        promptTokenCount: 0,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 5,
        totalTokenCount: 8,
      },
      { inputTokens: 0, outputTokens: 9 },
    ],
  ] as const)(
    'counts Gemini output tokens including separate thoughts once',
    async (usageMetadata, expected) => {
      const route = mkRoute('gemini', 'alias');
      vi.stubGlobal('fetch', async () =>
        Response.json({
          ...replies.gemini,
          modelVersion: 'served-v2',
          usageMetadata,
        }),
      );
      expect(
        await cm.completeInboxDecisionWithUsage(route, 'private', sig()),
      ).toStrictEqual({
        text: 'ok',
        metadata: {
          configuredModel: 'alias',
          responseModel: 'served-v2',
          ...expected,
        },
      });
    },
  );

  it.each([
    [
      'openai',
      {
        usage: {
          prompt_tokens: 120,
          completion_tokens: 40,
          prompt_tokens_details: null,
        },
      },
      { inputTokens: 120, outputTokens: 40 },
    ],
    [
      'openai',
      {
        usage: {
          prompt_tokens: 120,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: null },
        },
      },
      { inputTokens: 120, outputTokens: 40 },
    ],
    [
      'anthropic',
      {
        usage: {
          input_tokens: 120,
          output_tokens: 40,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
        },
      },
      { inputTokens: 120, outputTokens: 40 },
    ],
    [
      'gemini',
      {
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 40,
          cachedContentTokenCount: null,
          thoughtsTokenCount: null,
          totalTokenCount: null,
        },
      },
      { inputTokens: 120, outputTokens: 40 },
    ],
  ] as const)(
    'normalizes null optional counters for %s without dropping usage',
    async (protocol, fields, expected) => {
      const route = mkRoute(protocol, 'alias');
      vi.stubGlobal('fetch', async () =>
        Response.json({
          ...replies[protocol],
          ...(protocol === 'gemini'
            ? { modelVersion: 'served-v2' }
            : { model: 'served-v2' }),
          ...fields,
        }),
      );
      expect(
        await cm.completeInboxDecisionWithUsage(route, 'private', sig()),
      ).toStrictEqual({
        text: 'ok',
        metadata: {
          configuredModel: 'alias',
          responseModel: 'served-v2',
          ...expected,
        },
      });
    },
  );

  it.each([
    [
      'openai',
      {
        usage: {
          prompt_tokens: null,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 200 },
        },
      },
    ],
    [
      'gemini',
      {
        usageMetadata: {
          promptTokenCount: null,
          candidatesTokenCount: 4,
          cachedContentTokenCount: 200,
        },
      },
    ],
  ] as const)(
    'drops %s cache breakdowns when input tokens are absent',
    async (protocol, fields) => {
      const route = mkRoute(protocol, 'alias');
      vi.stubGlobal('fetch', async () =>
        Response.json({
          ...replies[protocol],
          ...(protocol === 'gemini'
            ? { modelVersion: 'served-v2' }
            : { model: 'served-v2' }),
          ...fields,
        }),
      );
      expect(
        await cm.completeInboxDecisionWithUsage(route, 'private', sig()),
      ).toStrictEqual({
        text: 'ok',
        metadata: {
          configuredModel: 'alias',
          responseModel: 'served-v2',
        },
      });
    },
  );
});
