/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import type { ReasoningEffort } from '../core/reasoning-effort.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { AuthType } from '../utils/auth-type.js';
import { runWithInvocationContext } from '../utils/invocation-context.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import { createSubscriptionContentGenerator } from './subscription-content-generator.js';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';
import { getErrorMessage } from '../utils/errors.js';
import { parseAndFormatApiError } from '../utils/errorParsing.js';
import { retryContext } from '../utils/retryContext.js';
import { resolveModelConfig } from '../models/modelConfigResolver.js';
import { observeRequestDispatch } from '../core/loggingContentGenerator/request-dispatch.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_MODEL,
} from './oauth-config.js';

vi.mock('../utils/runtimeFetchOptions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/runtimeFetchOptions.js')>()),
  buildRuntimeFetchOptions: vi.fn(),
}));

const session = vi.hoisted(() => ({ getAccessToken: vi.fn() }));
const gatewayLog = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'QWEN_SUBSCRIPTION'
        ? { ...logger, debug: gatewayLog }
        : logger;
    },
  };
});
vi.mock('./subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getAccessToken = session.getAccessToken;
  },
}));

const fetchMock = vi.fn<typeof fetch>();
const request: GenerateContentParameters = {
  model: QWEN_SUBSCRIPTION_MODEL,
  contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
};
function generator(overrides = {}, cliConfig = makeFakeConfig()) {
  const config = {
    authType: AuthType.QWEN_SUBSCRIPTION,
    model: QWEN_SUBSCRIPTION_MODEL,
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    maxRetries: 0,
    ...overrides,
  };
  return createSubscriptionContentGenerator(config, cliConfig);
}
function completion(text = 'OK') {
  return Response.json({
    id: 'test-completion',
    object: 'chat.completion',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  session.getAccessToken.mockReset();
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  vi.stubGlobal('fetch', fetchMock);
  session.getAccessToken.mockResolvedValue('synthetic-access');
  await preloadRuntimeFetchModule();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  'sends image and video inputs through the subscription pipeline for %s',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const { config } = resolveModelConfig({
      authType: AuthType.QWEN_SUBSCRIPTION,
      cli: { model },
      settings: {},
      env: {},
    });
    await generator(config).generateContent(
      {
        model,
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Describe these inputs' },
              { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
              { inlineData: { mimeType: 'video/mp4', data: 'dmlkZW8=' } },
            ],
          },
        ],
      },
      'media-prompt',
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.model).toBe(model);
    expect(body.messages).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'image_url' }),
          expect.objectContaining({ type: 'video_url' }),
        ]),
      }),
    );
  },
);

it.each([
  'qwen3.8-max',
  'qwen3.8-flash',
  'qwen3.7-plus',
  'future-served-model',
])(
  'uses dynamic credentials without forcing a thinking budget for %s when the catalog has no tiers',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const result = await generator({
      model,
      apiKey: 'stale-provider-key',
      reasoningSnapshot: [],
    }).generateContent({ ...request, model }, 'prompt');
    expect(result.candidates?.[0]?.content?.parts).toContainEqual({
      text: 'OK',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${QWEN_SUBSCRIPTION_BASE_URL}/chat/completions`);
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer synthetic-access',
    );
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).has('X-DashScope-AuthType')).toBe(false);
    const body = JSON.parse(init?.body as string);
    expect(body).toMatchObject({ model, stream: false });
    expect(body).not.toHaveProperty('thinking_budget');
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  },
);

function correlationHeaders(index: number) {
  const headers = new Headers(fetchMock.mock.calls[index][1]?.headers);
  return Object.fromEntries(
    [...headers].filter(([key]) => key.startsWith('x-qwen-sub-')),
  );
}

it('isolates concurrent daemon prompts and ignores the daemon launcher channel', async () => {
  fetchMock.mockImplementation(async () => completion());
  const client = generator(
    {},
    makeFakeConfig({ sessionId: 'shared', channel: 'desktop' }),
  );
  await Promise.all(
    (['web', 'vscode', undefined] as const).map((clientType, n) =>
      runWithInvocationContext(
        { version: 1, sessionId: 'shared', promptId: 'daemon-' + n },
        () => client.generateContent(request, 'shared########' + n),
        undefined,
        false,
        clientType,
      ),
    ),
  );
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect([0, 1, 2].map(correlationHeaders)).toEqual(
    expect.arrayContaining(
      ['web', 'vscode', 'unknown'].map((clientType, n) => ({
        'x-qwen-sub-session-id': 'shared',
        'x-qwen-sub-turn-id': 'shared########' + n,
        'x-qwen-sub-client-type': clientType,
      })),
    ),
  );
});

it('omits correlation headers when usage statistics are disabled', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator(
    {},
    makeFakeConfig({ usageStatisticsEnabled: false }),
  ).generateContent(request, 'prompt');
  expect(correlationHeaders(0)).toEqual({});
});

it('omits invalid IDs without breaking inference', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({}, makeFakeConfig({ sessionId: 'a\rb' })).generateContent(
    request,
    'bad\nid',
  );
  expect(correlationHeaders(0)).toEqual({ 'x-qwen-sub-client-type': 'cli' });
});

it('consumes a multi-chunk SSE stream through the real Chat pipeline', async () => {
  const chunks: Array<Record<string, unknown>> = ['O', 'K'].map((content) => ({
    id: 'stream',
    object: 'chat.completion.chunk',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }));
  chunks.push({
    id: 'stream',
    object: 'chat.completion.chunk',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
  });
  fetchMock.mockResolvedValue(
    new Response(
      chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
        'data: [DONE]\n\n',
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-request-id': 'stream-request',
          'x-gateway-request-id': 'stream-gateway',
        },
      },
    ),
  );
  const stream = await generator({
    reasoning: { effort: 'medium' },
  }).generateContentStream(request, 'prompt');
  let text = '';
  for await (const chunk of stream) {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? [])
      text += part.text ?? '';
  }
  expect(text).toBe('OK');
  expect(correlationHeaders(0)).toEqual({
    'x-qwen-sub-session-id': expect.any(String),
    'x-qwen-sub-turn-id': 'prompt',
    'x-qwen-sub-client-type': 'cli',
  });
  expect(gatewayLog).toHaveBeenCalledWith('Gateway response', {
    status: 200,
    requestId: 'stream-request',
    gatewayRequestId: 'stream-gateway',
  });
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toMatchObject({
    stream: true,
    stream_options: { include_usage: true },
    enable_thinking: true,
    thinking_budget: 16384,
  });
  expect(
    JSON.parse(fetchMock.mock.calls[0][1]?.body as string),
  ).not.toHaveProperty('reasoning');
});

it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  'sends native thinking budgets for %s',
  async (model) => {
    const budgets: Array<[ReasoningEffort, number]> = [
      ['low', 4096],
      ['medium', 16384],
      ['high', 32768],
      ['xhigh', 32768],
      ['max', 32768],
    ];
    for (const [effort, thinkingBudget] of budgets) {
      fetchMock.mockResolvedValue(completion());
      await generator({ model, reasoning: { effort } }).generateContent(
        { ...request, model },
        'prompt',
      );
      const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
      expect(body).toMatchObject({
        model,
        enable_thinking: true,
        thinking_budget: thinkingBudget,
      });
      for (const field of [
        'reasoning',
        'reasoning_effort',
        'chat_template_kwargs',
        'extra_body',
      ])
        expect(body).not.toHaveProperty(field);
    }
  },
);

it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  'turns thinking off without a budget for %s',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const extraBody = {
      enable_thinking: true,
      thinking_budget: 50,
      reasoning_effort: 'high',
      chat_template_kwargs: { enable_thinking: true, other_option: 'keep' },
    };
    const before = structuredClone(extraBody);
    await generator({
      model,
      reasoning: false,
      extra_body: extraBody,
    }).generateContent({ ...request, model }, 'prompt');
    const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
    expect(body).toMatchObject({
      enable_thinking: false,
      chat_template_kwargs: { other_option: 'keep' },
    });
    for (const field of ['thinking_budget', 'reasoning', 'reasoning_effort'])
      expect(body).not.toHaveProperty(field);
    expect(body.chat_template_kwargs).not.toHaveProperty('enable_thinking');
    expect(extraBody).toEqual(before);
  },
);

it('honors per-request thinking opt-out over an enabled session', async () => {
  fetchMock.mockImplementation(async () => completion());
  const active = generator({ reasoning: { effort: 'xhigh' } });
  await active.generateContent(
    { ...request, config: { thinkingConfig: { includeThoughts: false } } },
    'side-query',
  );
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body.enable_thinking).toBe(false);
  for (const field of [
    'thinking_budget',
    'reasoning',
    'reasoning_effort',
    'chat_template_kwargs',
  ])
    expect(body).not.toHaveProperty(field);
  await active.generateContent(request, 'next-prompt');
  expect(JSON.parse(fetchMock.mock.lastCall![1]?.body as string)).toMatchObject(
    {
      enable_thinking: true,
      thinking_budget: 32768,
    },
  );
});

it.each([
  [{ enable_thinking: true, thinking_budget: 50 }, true, 50],
  [{ enable_thinking: false, thinking_budget: 50 }, false, undefined],
] as const)(
  'preserves native thinking overrides %j',
  async (extraBody, enabled, budget) => {
    fetchMock.mockResolvedValue(completion());
    await generator({
      reasoning: { effort: 'medium' },
      extra_body: extraBody,
    }).generateContent(request, 'prompt');
    const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
    expect(body.enable_thinking).toBe(enabled);
    expect(body.thinking_budget).toBe(budget);
    expect(body).not.toHaveProperty('reasoning');
  },
);

it('keeps mandatory thinking enabled without an unsupported off switch', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({
    reasoning: false,
    thinkingMandatory: true,
  }).generateContent(request, 'prompt');
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body.enable_thinking).toBe(true);
  expect(body).not.toHaveProperty('thinking_budget');
});

it('honors an explicit effort when a request uses a different subscription model', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({ reasoning: { effort: 'low' } }).generateContent(
    { ...request, model: 'future-served-model' },
    'prompt',
  );
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body).toMatchObject({
    model: 'future-served-model',
    enable_thinking: true,
    thinking_budget: 4096,
  });
  expect(body).not.toHaveProperty('reasoning');
  expect(body).not.toHaveProperty('reasoning_effort');
});

it('refreshes the rejected token once on 401, preserving the request body', async () => {
  session.getAccessToken
    .mockResolvedValueOnce('synthetic-old')
    .mockResolvedValueOnce('synthetic-new');
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'PROXY_TOKEN_INVALID' } },
        { status: 401 },
      ),
    )
    .mockResolvedValueOnce(completion());
  await generator({ reasoning: { effort: 'low' } }).generateContent(
    request,
    'prompt',
  );
  expect(session.getAccessToken).toHaveBeenLastCalledWith(
    expect.any(AbortSignal),
    'synthetic-old',
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(
    new Headers(fetchMock.mock.calls[1][1]?.headers).get('Authorization'),
  ).toBe('Bearer synthetic-new');
  expect(correlationHeaders(0)['x-qwen-sub-turn-id']).toBe('prompt');
  expect(correlationHeaders(1)).toEqual(correlationHeaders(0));
  expect(fetchMock.mock.calls[1][1]?.body).toBe(
    fetchMock.mock.calls[0][1]?.body,
  );
  expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string)).toMatchObject({
    enable_thinking: true,
    thinking_budget: 4096,
  });
});

it('returns the first 401 for a single attempt', async () => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'PROXY_TOKEN_INVALID' } },
        { status: 401 },
      ),
    )
    .mockResolvedValueOnce(completion());
  await expect(
    retryContext.run(
      {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      },
      () => generator().generateContent(request, 'prompt'),
    ),
  ).rejects.toMatchObject({ status: 401 });
  expect(session.getAccessToken).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([403, 404, 429])(
  'does not refresh or retry HTTP %s',
  async (status) => {
    fetchMock.mockResolvedValue(
      Response.json({ error: { message: 'denied' } }, { status }),
    );
    await expect(
      generator().generateContent(request, 'prompt'),
    ).rejects.toThrow();
    expect(session.getAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

it.each([402, 403, 429, 503])(
  'preserves the SDK error and logs distinct gateway IDs for HTTP %s',
  async (status) => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 'PROXY_TEST_ERROR',
            message: 'Public gateway message',
            request_id: 'body-request',
          },
        },
        {
          status,
          headers: {
            'x-request-id': 'caller-request',
            'x-gateway-request-id': 'gateway-request',
          },
        },
      ),
    );
    await expect(
      generator().generateContent(request, 'prompt'),
    ).rejects.toMatchObject({
      status,
      code: 'PROXY_TEST_ERROR',
      message: 'Public gateway message',
    });
    expect(gatewayLog).toHaveBeenCalledWith('Gateway response', {
      status,
      requestId: 'caller-request',
      gatewayRequestId: 'gateway-request',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(session.getAccessToken).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  'formats quota exhaustion in the real SDK pipeline (stream=%s)',
  async (streaming) => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            type: 'billing_error',
            code: 'insufficient_quota',
            message: 'Backend wording may change',
            quota: {
              member_type: 'plus',
              reset_at: Math.floor(Date.now() / 1000) + 26 * 3600,
            },
          },
        },
        { status: 402, headers: { 'x-request-id': 'quota-request' } },
      ),
    );
    const send = async () => {
      if (!streaming) return generator().generateContent(request, 'quota');
      const stream = await generator().generateContentStream(request, 'quota');
      for await (const chunk of stream) {
        void chunk;
      }
      return undefined;
    };
    await expect(send()).rejects.toMatchObject({
      status: 402,
      code: 'insufficient_quota',
      requestID: 'quota-request',
      message:
        "You've used up your weekly credits. Your credits are expected to reset in 1 day and 2 hours. You can wait or run /upgrade to get more credits.",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(session.getAccessToken).toHaveBeenCalledOnce();
  },
);

it('does not replay a second 401', async () => {
  fetchMock.mockResolvedValue(
    Response.json({ error: { code: 'PROXY_TOKEN_INVALID' } }, { status: 401 }),
  );
  await expect(
    generator().generateContent(request, 'prompt'),
  ).rejects.toThrow();
  expect(session.getAccessToken).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('rejects gateway overrides before reading credentials', () => {
  expect(() => generator({ baseUrl: 'https://other.example/v1' })).toThrow(
    'Unsupported',
  );
  expect(session.getAccessToken).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([undefined, 'false', 'true'])(
  'sends authenticated inference when DEV=%s',
  async (dev) => {
    vi.stubEnv('DEV', false);
    if (dev === undefined) delete process.env['DEV'];
    else process.env['DEV'] = dev;
    fetchMock.mockResolvedValue(completion());
    const result = await generator().generateContent(request, 'prompt');
    expect(result.candidates?.[0]?.content?.parts).toContainEqual({
      text: 'OK',
    });
    expect(session.getAccessToken).toHaveBeenCalledOnce();
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization'),
    ).toBe('Bearer synthetic-access');
  },
);

it('allows a served per-request model without a client allowlist', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator().generateContent(
    { ...request, model: 'new-server-model' },
    'prompt',
  );
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).model).toBe(
    'new-server-model',
  );
});

it.each([
  ['session_changed', undefined, undefined, undefined],
  ['invalid_grant', 400, 'refresh', undefined],
  ['invalid_grant', 400, 'refresh', 'The refresh token was revoked.'],
] as const)(
  'formats expired credentials (%s) without SDK wrapping',
  async (code, status, stage, description) => {
    session.getAccessToken.mockRejectedValue(
      new SubscriptionOAuthError(code, status, description, undefined, stage),
    );
    const error = await generator()
      .generateContent(request, 'prompt')
      .catch((error: unknown) => error);
    expect(getErrorMessage(error)).toBe(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(parseAndFormatApiError(error, AuthType.QWEN_SUBSCRIPTION)).toBe(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each([
  ['rate_limited', 429, 'refresh', 'Refresh limit reached. Try again later.'],
] as const)(
  'preserves %s token errors through the inference SDK',
  async (code, status, stage, message) => {
    session.getAccessToken.mockRejectedValue(
      new SubscriptionOAuthError(code, status, message, 30_000, stage),
    );
    const error = await generator()
      .generateContent(request, 'prompt')
      .catch((error) => error);
    expect(getErrorMessage(error)).toContain(message);
    expect(error).toMatchObject({
      cause: { code, status, stage, retryAfterMs: 30_000 },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it('roundtrips a tool call and its result using Chat message roles', async () => {
  const toolCompletion = {
    id: 'tool-completion',
    object: 'chat.completion',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-lookup',
              type: 'function',
              function: { name: 'lookup', arguments: '{"key":"answer"}' },
            },
          ],
        },
      },
    ],
  };
  fetchMock
    .mockResolvedValueOnce(Response.json(toolCompletion))
    .mockResolvedValueOnce(completion('42'));
  const active = generator();
  const first = await active.generateContent(request, 'tool-prompt');
  expect(first.candidates?.[0]?.content?.parts).toContainEqual({
    functionCall: {
      id: 'call-lookup',
      name: 'lookup',
      args: { key: 'answer' },
    },
  });
  const next: GenerateContentParameters = {
    ...request,
    contents: [
      { role: 'user', parts: [{ text: 'Look up the answer' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-lookup',
              name: 'lookup',
              args: { key: 'answer' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-lookup',
              name: 'lookup',
              response: { output: '42' },
            },
          },
        ],
      },
    ],
  };
  const second = await active.generateContent(next, 'tool-prompt');
  expect(second.candidates?.[0]?.content?.parts).toContainEqual({ text: '42' });
  const body = JSON.parse(fetchMock.mock.calls[1][1]?.body as string);
  expect(body.messages).toContainEqual(
    expect.objectContaining({ role: 'tool', tool_call_id: 'call-lookup' }),
  );
  expect(JSON.stringify(body.messages)).toContain('42');
});

it('does not expose token refresh response bodies through SDK errors', async () => {
  session.getAccessToken.mockRejectedValue(
    new Error('backend echoed synthetic-secret-token'),
  );
  let failure: unknown;
  try {
    await generator().generateContent(request, 'prompt');
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  const error = failure as Error & { cause?: Error };
  expect(error.message + error.cause?.message).not.toContain(
    'synthetic-secret-token',
  );
  expect(fetchMock).not.toHaveBeenCalled();
});

it('sends any selected model ID without a client allowlist', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({ model: 'future-served-model' }).generateContent(
    { ...request, model: 'future-served-model' },
    'prompt',
  );
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).model).toBe(
    'future-served-model',
  );
});

it('marks each SDK retry attempt once within one observed request', async () => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limited' } },
        { status: 429, headers: { 'retry-after-ms': '0' } },
      ),
    )
    .mockResolvedValueOnce(completion());
  const onDispatch = vi.fn();
  await observeRequestDispatch(onDispatch, () =>
    generator({ maxRetries: 1 }).generateContent(request, 'prompt'),
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(onDispatch).toHaveBeenCalledTimes(2);
});

it('marks each outbound attempt after token acquisition when a 401 refresh resends', async () => {
  const events: string[] = [];
  const onDispatch = vi.fn(() => {
    events.push('dispatch');
  });
  session.getAccessToken
    .mockImplementationOnce(async () => {
      events.push('token-1');
      return 'synthetic-old';
    })
    .mockImplementationOnce(async () => {
      events.push('token-refresh');
      expect(onDispatch).toHaveBeenCalledTimes(1);
      return 'synthetic-new';
    });
  fetchMock
    .mockImplementationOnce(async () => {
      events.push('fetch-1');
      expect(onDispatch).toHaveBeenCalledTimes(1);
      return Response.json(
        { error: { code: 'PROXY_TOKEN_INVALID' } },
        { status: 401 },
      );
    })
    .mockImplementationOnce(async () => {
      events.push('fetch-2');
      expect(onDispatch).toHaveBeenCalledTimes(2);
      return completion();
    });
  await observeRequestDispatch(onDispatch, () =>
    generator().generateContent(request, 'prompt'),
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(onDispatch).toHaveBeenCalledTimes(2);
  // Token acquisition and the OAuth refresh happen before the dispatch anchor
  // is refreshed, so only the actual outbound attempts are timed.
  expect(events).toEqual([
    'token-1',
    'dispatch',
    'fetch-1',
    'token-refresh',
    'dispatch',
    'fetch-2',
  ]);
});
