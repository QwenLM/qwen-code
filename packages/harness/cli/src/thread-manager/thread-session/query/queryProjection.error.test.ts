/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsTransport,
  CustomApiImpl,
  CustomModelProvider,
  CustomProviderConfig,
  CustomResponse,
  ModelInferenceError,
  ModelTransportManager,
  OPENAI_CHAT_COMPLETIONS,
  type Model,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import { buildResultError } from './queryProjection.js';

describe('Provider error result projection', () => {
  it.each(['112', '140', 'EXTERNAL_TOKEN_RATE_LIMITED', undefined])(
    'forwards the original code %s without parsing the message or HTTP status',
    (code) => {
      const error = new ModelInferenceError('HTTP 503', {
        code,
        kind: 'server',
        status: 503,
        phase: 'before_output',
      });
      const result = buildResultError(
        'error_during_execution',
        {
          error,
          errors: [error.message],
          durationMs: 0,
          numTurns: 0,
        },
        'provider-error-session',
      );
      expect(result).toMatchObject({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
      });
      if (code === undefined) expect(result).not.toHaveProperty('error_code');
      else expect(result).toHaveProperty('error_code', code);
    },
  );

  it('uses the existing 100400 code and message fields for host presentation', () => {
    const error = new ModelInferenceError('HTTP 400', {
      code: '100400',
      kind: 'invalid_request',
      status: 400,
      phase: 'before_output',
      qoderApiError: {
        source: 'qoder_api',
        code: '100400',
        message: 'Upstream model service rejected the request',
      },
    });
    const result = buildResultError(
      'error_during_execution',
      { error, errors: [error.message], durationMs: 0, numTurns: 0 },
      'provider-error-session',
    );
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({
      error_code: '100400',
      error_message: 'Upstream model service rejected the request',
    });
  });
});

describe('Custom Provider CLI codes through the SDK result chain', () => {
  it.each([
    {
      status: 403,
      body: 'Forbidden',
      message: expect.stringContaining('HTTP 403: Forbidden'),
    },
    {
      status: 400,
      body: '{"error":{"message":"Unsupported tool schema"}}',
      message: 'Unsupported tool schema',
    },
    {
      status: 403,
      body: '{"message":"Access denied for secret-key"}',
      apiKey: 'secret-key',
      message: 'Access denied for [REDACTED]',
    },
    {
      status: 200,
      body: 'data: not-json\n\n',
      message: expect.stringContaining('invalid SSE event'),
    },
  ])(
    'forwards 200001 and the message from HTTP $status: $body',
    async ({ status, body, message, apiKey }) => {
      const model: Model = {
        source: 'custom',
        key: 'custom/test-model',
        displayName: 'Test model',
        capabilities: {
          tools: true,
          vision: false,
          reasoning: { supported: false, supportedEfforts: [] },
          contextWindows: [],
        },
        limits: { maxContextTokens: 8192 },
      };
      const provider = new CustomModelProvider({
        config: new CustomProviderConfig({
          providerId: 'custom',
          baseUrl: 'https://unused.invalid',
          apiKey,
          protocol: OPENAI_CHAT_COMPLETIONS,
          models: [model],
        }),
        transportManager: new ModelTransportManager([
          new ChatCompletionsTransport(),
        ]),
        client: {
          api: new CustomApiImpl({
            execute: async () =>
              new CustomResponse({ raw: new Response(body, { status }) }),
            invoke: async () => {},
            insert: () => {},
            append: () => {},
          }),
        },
        settingsService: new SettingsService(),
        scope: 'user',
      });
      try {
        const response = await provider.inference({
          resolution: { model, config: {} },
          prompt: { messages: [{ role: 'user', content: 'hello' }] },
        });
        const error: unknown = await response.completed.catch(
          (failure: unknown) => failure,
        );
        expect(error).toBeInstanceOf(ModelInferenceError);
        const result = buildResultError(
          'error_during_execution',
          {
            error,
            errors: [(error as Error).message],
            durationMs: 0,
            numTurns: 0,
          },
          'custom-provider-error-session',
        );
        expect(JSON.parse(JSON.stringify(result))).toMatchObject({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          error_code: '200001',
          error_message: message,
        });
        if (apiKey) expect(JSON.stringify(result)).not.toContain(apiKey);
      } finally {
        await provider.stop();
      }
    },
  );
});
