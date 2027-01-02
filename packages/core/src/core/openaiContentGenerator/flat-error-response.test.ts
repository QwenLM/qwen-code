/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { AuthType } from '../../utils/auth-type.js';
import type { Config } from '../../config/config.js';
import { getErrorStatus } from '../../utils/errors.js';
import { classifyRetryError } from '../../utils/retryErrorClassification.js';
import { getRateLimitErrorDetails } from '../../utils/rateLimit.js';
import { parseAndFormatApiError } from '../../utils/errorParsing.js';

const SGLANG_MESSAGE =
  "The input (90000 tokens) is longer than the model's context length (32768 tokens).";
const FLAT_ERROR = {
  object: 'error',
  message: SGLANG_MESSAGE,
  code: 400,
};

let server: Server;
let baseUrl: string;
let responseMode: 'flat' | 'envelope';
let responseStatus: number;
let responseContentType: string;
let responseBody: unknown;
let rawResponseBody: string | undefined;
let requestCount: number;

beforeAll(async () => {
  const { preloadRuntimeFetchModule } = await import(
    '../../utils/runtimeFetchOptions.js'
  );
  await preloadRuntimeFetchModule();

  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requestCount += 1;
      res.writeHead(responseStatus, {
        'Content-Type': responseContentType,
      });
      const body =
        responseBody === undefined
          ? responseMode === 'flat'
            ? FLAT_ERROR
            : {
                error: {
                  message: 'invalid request',
                  type: 'invalid_request_error',
                  code: null,
                },
              }
          : responseBody;
      res.end(rawResponseBody ?? JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/v1`;
});

beforeEach(() => {
  responseMode = 'flat';
  responseStatus = 400;
  responseContentType = 'application/json';
  responseBody = undefined;
  rawResponseBody = undefined;
  requestCount = 0;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

function createGenerator(
  overrides: Partial<ContentGeneratorConfig> = {},
): OpenAIContentGenerator {
  const contentGeneratorConfig: ContentGeneratorConfig = {
    model: 'test-model',
    apiKey: 'test-key',
    baseUrl,
    authType: AuthType.USE_OPENAI,
    maxRetries: 0,
    ...overrides,
  };
  const cliConfig = {
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getSessionId: () => 'test-session',
  } as unknown as Config;
  const provider = new DefaultOpenAICompatibleProvider(
    contentGeneratorConfig,
    cliConfig,
  );
  return new OpenAIContentGenerator(
    contentGeneratorConfig,
    cliConfig,
    provider,
  );
}

async function captureFailure(
  streaming: boolean,
  overrides: Partial<ContentGeneratorConfig> = {},
): Promise<unknown> {
  const generator = createGenerator(overrides);
  const contents: Content[] = [
    { role: 'user', parts: [{ text: 'context overflow' }] },
  ];
  try {
    if (!streaming) {
      await generator.generateContent(
        { model: 'test-model', contents },
        'prompt-flat-error',
      );
    } else {
      const stream = await generator.generateContentStream(
        { model: 'test-model', contents },
        'prompt-flat-error-stream',
      );
      for await (const chunk of stream) {
        void chunk;
      }
    }
  } catch (error) {
    return error;
  }
  throw new Error('Expected the flat 400 response to fail');
}

describe('flat OpenAI-compatible error responses', () => {
  it.each([false, true])(
    'preserves the SGLang body and fail-fast classification (streaming=%s)',
    async (streaming) => {
      const caught = await captureFailure(streaming);

      expect(getErrorStatus(caught)).toBe(400);
      expect(caught).toMatchObject({
        error: {
          object: 'error',
          message: SGLANG_MESSAGE,
          code: 400,
        },
      });
      expect(getRateLimitErrorDetails(caught).providerMessage).toBe(
        SGLANG_MESSAGE,
      );
      expect(parseAndFormatApiError(caught)).toBe(
        `[API Error: 400 ${SGLANG_MESSAGE}]`,
      );
      expect(classifyRetryError(caught)).toMatchObject({
        diagnosis: 'fail-fast',
        reason: 'client-error',
        statusCode: 400,
      });
      expect(requestCount).toBe(1);
    },
  );

  it('leaves an existing OpenAI error envelope unchanged', async () => {
    responseMode = 'envelope';
    const caught = await captureFailure(false);

    expect(getErrorStatus(caught)).toBe(400);
    expect(caught).toMatchObject({
      error: {
        message: 'invalid request',
        type: 'invalid_request_error',
        code: null,
      },
    });
    expect(getRateLimitErrorDetails(caught)).toMatchObject({
      providerMessage: 'invalid request',
    });
    expect(classifyRetryError(caught).reason).toBe('client-error');
    expect(requestCount).toBe(1);
  });

  it.each([null, false, '', 0])(
    'uses the flat message when the existing error value is unusable (%s)',
    async (error) => {
      responseBody = {
        object: 'error',
        message: 'usable provider message',
        error,
      };
      const caught = await captureFailure(false);

      expect(getRateLimitErrorDetails(caught).providerMessage).toBe(
        'usable provider message',
      );
      expect(classifyRetryError(caught).reason).toBe('client-error');
    },
  );

  it('redacts credentials throughout the preserved error body', async () => {
    responseBody = {
      object: 'error',
      message:
        'rejected test-key and Bearer custom-authorization via https://user:pass@proxy.local/v1',
      detail: { echoedKey: 'test-key' },
    };
    const caught = await captureFailure(false, {
      customHeaders: { authorization: 'Bearer custom-authorization' },
    });
    const rendered = JSON.stringify(caught);

    expect(rendered).not.toContain('test-key');
    expect(rendered).not.toContain('custom-authorization');
    expect(rendered).not.toContain('user:pass');
    expect(rendered).toContain('<redacted>');
    expect(getRateLimitErrorDetails(caught).providerMessage).toContain(
      'https://<redacted>@proxy.local/v1',
    );
  });

  it('does not surface an oversized flat error body', async () => {
    responseBody = {
      object: 'error',
      message: 'x'.repeat(64_001),
    };
    const caught = await captureFailure(false);

    expect(getRateLimitErrorDetails(caught).providerMessage).toBeUndefined();
    expect(JSON.stringify(caught)).not.toContain('x'.repeat(100));
    expect(classifyRetryError(caught).reason).toBe('empty-body-4xx');
  });

  it('keeps a permanent client error provider message ahead of timeout advice', async () => {
    responseBody = {
      object: 'error',
      message: 'upstream request timeout',
    };
    const caught = await captureFailure(false);
    const rendered = parseAndFormatApiError(caught);

    expect(rendered).toContain('upstream request timeout');
    expect(rendered).not.toContain('Request timeout after');
    expect(rendered).not.toContain('Troubleshooting tips');
  });

  it.each(['json', 'text'])(
    'leaves a non-matching %s error body on the original SDK path',
    async (kind) => {
      if (kind === 'json') {
        responseBody = { message: 'not an error object' };
      } else {
        responseContentType = 'text/plain';
        rawResponseBody = 'plain gateway failure';
      }
      const caught = await captureFailure(false);

      expect(getErrorStatus(caught)).toBe(400);
      expect(getRateLimitErrorDetails(caught).providerMessage).toBeUndefined();
      expect(classifyRetryError(caught).reason).toBe(
        kind === 'json' ? 'empty-body-4xx' : 'client-error',
      );
    },
  );

  it('does not reinterpret a successful response with an error object field', async () => {
    responseStatus = 200;
    responseBody = {
      id: 'chatcmpl-test',
      object: 'error',
      created: 0,
      model: 'test-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'accepted' },
          finish_reason: 'stop',
        },
      ],
    };
    const generated = await createGenerator().generateContent(
      {
        model: 'test-model',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      },
      'prompt-success-control',
    );

    expect(generated.candidates?.[0]?.content?.parts?.[0]?.text).toBe(
      'accepted',
    );
  });
});
