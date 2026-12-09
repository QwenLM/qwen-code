/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import type { CustomClient } from '../../client/customClient.js';
import {
  ClientError,
  INCOMPLETE_STREAM_CODE,
} from '../../client/clientError.js';
import { PREDICTION_FORK_REQUEST } from '../../model-request/request-scope.js';
import { getServerErrorMessage } from '../../utils/serverErrorMessage.js';
import { CustomApiImpl } from '../../client/impl/custom.js';
import { CustomOutboundPipeline } from '../../client/pipeline/customOutboundPipeline.js';
import { CustomResponse } from '../../client/response/customResponse.js';
import type { Model } from '../model/model.js';
import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import {
  classifyClientError,
  ModelInferenceError,
} from '../modelInferenceError.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import { OPENAI_CHAT_COMPLETIONS } from '../transport/modelProtocol.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { GeminiTransport } from '../transport/impl/geminiTransport.js';
import { buildModelPrompt } from '../../core/model-request-execution.js';
import { MISSING_TOOL_NAME } from '../../protocol/provider/request-converter.js';
import { CustomModelProvider } from './customModelProvider.js';
import { createRetryingCustomInference } from './customModelInference.js';
import { CustomProviderConfig } from './customProviderConfig.js';

const model: Model = {
  source: 'local',
  key: 'local/m',
  displayName: 'M',
  capabilities: {
    tools: true,
    vision: false,
    reasoning: { supported: true, supportedEfforts: ['low'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200000 },
};
const start = (id = 'message'): ModelStreamEvent => ({
  type: 'message_start',
  message: { id, model: 'm', role: 'assistant' },
});
function text(value = 'answer'): ModelStreamEvent[] {
  return [
    {
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: value },
    },
    { type: 'content_block_stop', index: 0 },
  ];
}
function think(index = 0): ModelStreamEvent[] {
  return [
    {
      type: 'content_block_start',
      index,
      contentBlock: { type: 'thinking', thinking: '' },
    },
    {
      type: 'content_block_delta',
      index,
      delta: { type: 'thinking_delta', thinking: `thought-${index}` },
    },
    { type: 'content_block_stop', index },
  ];
}
const terminal: ModelStreamEvent[] = [
  {
    type: 'message_delta',
    delta: { stopReason: 'end_turn' },
    usage: { inputTokens: 10, outputTokens: 2 },
  },
  { type: 'message_stop' },
];
const socketError = () =>
  Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
function setup(
  step: (
    attempt: number,
    request: ModelStreamRequest,
  ) => AsyncGenerator<ModelStreamEvent>,
  transport?: ModelTransport,
  client = {} as CustomClient,
) {
  const requests: ModelStreamRequest[] = [];
  const stream = vi.fn<ModelTransport['stream']>((_client, request) => {
    requests.push(request);
    return step(requests.length, request);
  });
  const provider = new CustomModelProvider({
    transportManager: new ModelTransportManager([
      transport ?? { protocol: OPENAI_CHAT_COMPLETIONS, stream },
    ]),
    config: new CustomProviderConfig({
      providerId: 'local',
      baseUrl: 'https://unused.invalid',
      apiKey: 'secret-key',
      protocol: transport?.protocol ?? OPENAI_CHAT_COMPLETIONS,
      models: [model],
    }),
    client,
    settingsService: new SettingsService(),
    scope: 'user',
  });
  const input: ModelStreamRequest = {
    resolution: { model, config: { sampling: { temperature: 0.2 } } },
    prompt: { messages: [{ role: 'user', content: 'hello' }] },
  };
  return {
    provider,
    input,
    stream,
    requests,
    execute: () => provider.inference(input),
  };
}
async function events(response: ModelStreamResponse) {
  const collected = [];
  for await (const event of response.events) collected.push(event);
  return collected;
}
function failures(response: ModelStreamResponse) {
  return Promise.all([
    response.completed.catch((error: unknown) => error),
    events(response).catch((error: unknown) => error),
  ]);
}
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CustomModelProvider inference retries', () => {
  it.each([
    'HTTP 500',
    'HTTP 429',
    'connection failure',
    'interrupted reasoning',
    'empty completion',
    'reasoning-only completion',
    'premature EOF',
  ])('attempts a prediction fork only once after %s', async (failure) => {
    const h = setup(async function* () {
      if (failure.startsWith('HTTP')) {
        throw new ClientError('transient', {
          statusCode: failure === 'HTTP 500' ? 500 : 429,
        });
      }
      yield start();
      if (
        failure === 'interrupted reasoning' ||
        failure === 'reasoning-only completion'
      ) {
        yield* think();
      }
      if (
        failure === 'connection failure' ||
        failure === 'interrupted reasoning'
      ) {
        throw socketError();
      }
      if (failure !== 'premature EOF') yield* terminal;
    });
    Object.assign(h.input, { [PREDICTION_FORK_REQUEST]: true });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBeInstanceOf(ModelInferenceError);
    expect(streamed).toBe(completed);
    expect(h.stream).toHaveBeenCalledOnce();
    expect((await response.partial).blocks).toEqual(
      failure.includes('reasoning')
        ? [{ type: 'thinking', thinking: 'thought-0' }]
        : [],
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries before payload even when only completed is consumed and preserves model/prompt', async () => {
    const h = setup(async function* (attempt) {
      yield start();
      if (attempt === 1) throw socketError();
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    await vi.runAllTimersAsync();
    expect((await response.completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
    expect(h.stream).toHaveBeenCalledTimes(2);
    for (const request of h.requests) {
      expect(request.resolution).toBe(h.input.resolution);
      expect(request.prompt).toBe(h.input.prompt);
    }
    expect(
      (await events(response)).filter(
        (event) => event.type === 'message_start',
      ),
    ).toHaveLength(1);
  });

  it('delivers reasoning live but aggregates only the successful attempt', async () => {
    const h = setup(async function* (attempt) {
      yield start(`a${attempt}`);
      if (attempt === 1) {
        yield* think();
        yield* think(1);
        throw socketError();
      }
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const iterator = response.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({
      type: 'message_start',
      message: { id: 'a1' },
    });
    expect(h.stream).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(await response.completed).toMatchObject({
      messageId: 'a2',
      blocks: [{ type: 'text', text: 'answer' }],
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
  });

  it('exhausts the reasoning budget with the same terminal error on both channels', async () => {
    const h = setup(async function* (attempt) {
      yield start(`a${attempt}`);
      yield* think();
      throw socketError();
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({ kind: 'network', phase: 'after_output' });
    expect(h.stream).toHaveBeenCalledTimes(3);
    expect((await response.partial).messageId).toBe('a3');
  });

  it.each(['text', 'tool'] as const)(
    'protects emitted %s from replay',
    async (kind) => {
      const h = setup(async function* () {
        yield start();
        if (kind === 'text') yield* text('partial');
        else
          yield {
            type: 'content_block_start',
            index: 0,
            contentBlock: {
              type: 'tool_use',
              id: 'call',
              name: 'read',
              input: {},
            },
          };
        throw socketError();
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      expect((await failed)[0]).toMatchObject({ phase: 'after_output' });
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it('never replays a delivered complete tool', async () => {
    const tool = setup(async function* () {
      yield start();
      yield {
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'tool_use', id: 'call', name: 'read', input: {} },
      };
      yield { type: 'content_block_stop', index: 0 };
      throw socketError();
    });
    const failed = failures(await tool.execute());
    await vi.runAllTimersAsync();
    await failed;
    expect(tool.stream).toHaveBeenCalledTimes(1);
  });

  it.each(['empty', 'thinking', 'truncated', 'fork'])(
    'handles %s completion after an async question without weakening recovery',
    async (kind) => {
      const h = setup(async function* () {
        yield start();
        if (kind === 'thinking') yield* think();
        if (kind !== 'truncated') yield* terminal;
      });
      Object.assign(h.input, {
        prompt: {
          messages: [
            {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'ask', name: 'AskUserQuestionAsync', arguments: '{}' },
              ],
            },
            { role: 'tool', toolCallId: 'ask', content: 'published' },
          ],
        },
      });
      if (kind === 'fork')
        Object.assign(h.input, { [PREDICTION_FORK_REQUEST]: true });
      const response = await h.execute();
      const completed = response.completed.catch((error: unknown) => error);
      const emitted = (async () => {
        const items = [];
        try {
          for await (const event of response.events) items.push(event);
        } catch {
          /* asserted through completed */
        }
        return items;
      })();
      await vi.runAllTimersAsync();
      const result = await completed;
      if (kind === 'empty') {
        expect(result).toMatchObject({ stopReason: 'end_turn', blocks: [] });
        expect(h.requests).toHaveLength(1);
        expect(
          (await emitted).filter((e) => e.type === 'message_complete'),
        ).toHaveLength(1);
      } else {
        expect(result).toMatchObject({
          code:
            kind === 'truncated'
              ? INCOMPLETE_STREAM_CODE
              : 'empty_assistant_completion',
        });
        expect(h.requests).toHaveLength(
          kind === 'fork' ? 1 : kind === 'truncated' ? 5 : 3,
        );
        expect(
          (await emitted).filter((e) => e.type === 'message_complete'),
        ).toHaveLength(0);
      }
    },
  );

  it.each([false, true])(
    'bounds semantic-empty replays independently (reasoning=%s)',
    async (reasoning) => {
      const h = setup(async function* () {
        yield start();
        if (reasoning) yield* think();
        yield* terminal;
      });
      const response = await h.execute();
      const failed = failures(response);
      await vi.runAllTimersAsync();
      expect((await failed)[0]).toMatchObject({
        code: 'empty_assistant_completion',
      });
      expect(h.stream).toHaveBeenCalledTimes(3);
    },
  );

  it('only publishes terminal events from a validated completion', async () => {
    const h = setup(async function* (attempt) {
      yield start();
      if (attempt === 1) yield* think();
      else yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const collected = events(response);
    await vi.runAllTimersAsync();
    await response.completed;
    expect(
      (await collected).filter((event) => event.type === 'message_complete'),
    ).toHaveLength(1);
    expect(
      (await collected).filter((event) => event.type === 'message_stop'),
    ).toHaveLength(1);
  });

  it('bounds repeated transport failures to five attempts', async () => {
    const h = setup(async function* () {
      yield start();
      throw socketError();
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    await failed;
    expect(h.stream).toHaveBeenCalledTimes(5);
  });

  it.each(['refusal', 'max_tokens'] as const)(
    'never retries after %s',
    async (stopReason) => {
      const h = setup(async function* () {
        yield start();
        yield { type: 'message_delta', delta: { stopReason } };
        throw socketError();
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      await failed;
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { statusCode: 400, code: '200001' },
    { statusCode: 401, code: undefined },
    { statusCode: 403, code: '200001' },
    { statusCode: 404, code: '200001' },
    { statusCode: 405, code: '200001' },
    { statusCode: 413, code: undefined },
  ])(
    'assigns $code to terminal HTTP $statusCode and redacts the API key',
    async ({ statusCode, code }) => {
      const h = setup(async function* () {
        yield start();
        throw new ClientError('upstream rejected secret-key', { statusCode });
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [error, streamed] = await failed;
      expect(error).toBe(streamed);
      expect(error).toMatchObject({
        status: statusCode,
        phase: 'before_output',
        message: 'upstream rejected [REDACTED]',
      });
      expect((error as ModelInferenceError).code).toBe(code);
      expect(getServerErrorMessage(error)).toBe(
        code ? 'upstream rejected [REDACTED]' : undefined,
      );
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves partial output and failure identity when assigning a code after output', async () => {
    const cause = new ClientError('Bad Request', {
      statusCode: 400,
      requestId: 'upstream-request',
    });
    const h = setup(async function* () {
      yield start();
      yield* text('partial answer');
      throw cause;
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({
      code: '200001',
      kind: 'invalid_request',
      status: 400,
      phase: 'after_output',
      requestId: 'upstream-request',
    });
    expect((completed as Error).cause).toBe(cause);
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'partial answer' },
    ]);
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  it.each([408, 429, 500, 502, 503])(
    'retries transient HTTP %s',
    async (statusCode) => {
      const h = setup(async function* (attempt) {
        if (attempt === 1) throw new ClientError('transient', { statusCode });
        yield start();
        yield* text();
        yield* terminal;
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      await response.completed;
      expect(h.stream).toHaveBeenCalledTimes(2);
    },
  );

  it('reports 200001 after exhausting the existing HTTP 502 retry budget', async () => {
    const h = setup(async function* () {
      yield* [];
      throw new ClientError('Bad Gateway', { statusCode: 502 });
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    const [error, streamed] = await failed;
    expect(error).toBe(streamed);
    expect(error).toMatchObject({
      code: '200001',
      status: 502,
      kind: 'server',
    });
    expect(h.stream).toHaveBeenCalledTimes(5);
  });

  it.each([
    { code: '112', responseBody: '{"code":112,"message":"quota"}' },
    {
      code: 'permission_error',
      responseBody: '{"error":{"code":"permission_error","message":"denied"}}',
    },
    {
      code: '200001',
      responseBody: '{"error":{"code":"  ","message":"denied"}}',
    },
  ])(
    'reports $code for the upstream error envelope',
    async ({ code, responseBody }) => {
      const h = setup(async function* () {
        yield* [];
        throw new ClientError('Forbidden', { statusCode: 403, responseBody });
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [error, streamed] = await failed;
      expect(error).toBe(streamed);
      expect(error).toMatchObject({ code, status: 403 });
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['protocol', 'certificate'] as const)(
    'does not retry %s errors with nested network causes',
    async (kind) => {
      const cause = socketError();
      const error =
        kind === 'protocol'
          ? new ModelInferenceError('invalid sequence', {
              kind: 'protocol',
              phase: 'before_output',
              cause,
            })
          : Object.assign(new Error('certificate rejected', { cause }), {
              code: 'CERT_HAS_EXPIRED',
            });
      const h = setup(async function* () {
        yield* [];
        throw error;
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [failure] = await failed;
      if (kind === 'protocol') {
        expect(failure).toMatchObject({ code: '200001', kind: 'protocol' });
      }
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it('honors Retry-After and cancels a backoff without sending again', async () => {
    const h = setup(async function* () {
      yield* [];
      throw new ModelInferenceError('busy', {
        kind: 'server',
        phase: 'before_output',
        retryAfterMs: 2000,
      });
    });
    const controller = new AbortController();
    const response = await h.provider.inference({
      ...h.input,
      control: { signal: controller.signal },
    });
    const failed = failures(response);
    await flush();
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.stream).toHaveBeenCalledTimes(1);
    const reason = new Error('cancel retry');
    controller.abort(reason);
    expect((await failed)[0]).toBe(reason);
    expect(h.requests[0].control?.signal?.aborted).toBe(true);
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  it('cancel aborts an active transport even without a caller signal and ignores late events', async () => {
    const h = setup(async function* (_attempt, request) {
      yield start();
      yield* think();
      await new Promise<void>((resolve) =>
        request.control?.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      yield* text('late');
      yield* terminal;
    });
    const response = await h.execute();
    const failed = failures(response);
    await flush();
    const reason = new Error('explicit cancellation');
    await response.cancel?.(reason);
    const [error, streamed] = await failed;
    expect(error).toBe(reason);
    expect(streamed).toBe(reason);
    expect(h.requests[0].control?.signal?.aborted).toBe(true);
    expect((await response.partial).blocks).toEqual([
      { type: 'thinking', thinking: 'thought-0' },
    ]);
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'detects EOF without message_stop (stop reason received=%s)',
    async (hasReason) => {
      const h = setup(async function* (attempt) {
        yield start();
        if (attempt === 1) {
          if (hasReason) yield terminal[0];
          return;
        }
        yield* text();
        yield* terminal;
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      expect((await response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
      expect(h.stream).toHaveBeenCalledTimes(2);
    },
  );

  it('preserves visible output on EOF without replaying', async () => {
    const h = setup(async function* () {
      yield start();
      yield* text('partial');
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({
      kind: 'network',
      code: INCOMPLETE_STREAM_CODE,
      phase: 'after_output',
    });
    expect(h.stream).toHaveBeenCalledOnce();
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'partial' },
    ]);
  });

  it.each(['refusal', 'max_tokens'] as const)(
    'accepts a normal %s completion without resampling',
    async (stopReason) => {
      const h = setup(async function* () {
        yield start();
        yield { type: 'message_delta', delta: { stopReason } };
        yield { type: 'message_stop' };
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      expect((await response.completed).stopReason).toBe(stopReason);
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps malformed responses terminal even with a nested socket error', async () => {
    const h = setup(async function* () {
      yield start();
      throw new ClientError('invalid SSE event', {
        code: 'malformed_response',
        cause: socketError(),
      });
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    expect((await failed)[0]).toMatchObject({
      kind: 'protocol',
      code: '200001',
    });
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  it('stop cancels pending retries without stopping another provider', async () => {
    const h = setup(async function* () {
      yield start();
      throw socketError();
    });
    const other = setup(async function* () {
      yield start();
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const failed = failures(response);
    await flush();
    await h.provider.stop();
    const [error, streamed] = await failed;
    expect(error).toBe(streamed);
    expect(error).toMatchObject({ name: 'AbortError' });
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect((await (await other.execute()).completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
  });

  it('isolates concurrent inference retry state', async () => {
    const counts = new Map<string, number>();
    const h = setup(async function* (_attempt, request) {
      const key = String(request.prompt.messages[0].content);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count === 1) throw socketError();
      yield start(key);
      yield* text(key);
      yield* terminal;
    });
    const first = await h.execute();
    const second = await h.provider.inference({
      ...h.input,
      prompt: { messages: [{ role: 'user', content: 'other' }] },
    });
    await vi.runAllTimersAsync();
    expect((await first.completed).blocks).toEqual([
      { type: 'text', text: 'hello' },
    ]);
    expect((await second.completed).blocks).toEqual([
      { type: 'text', text: 'other' },
    ]);
    expect([...counts.values()]).toEqual([2, 2]);
  });
});

describe('shared retry error isolation', () => {
  it.each([
    {
      failure: new ClientError('Forbidden', { statusCode: 403 }),
      code: undefined,
    },
    {
      failure: new ClientError('invalid SSE event', {
        code: 'malformed_response',
      }),
      code: 'malformed_response',
    },
  ])(
    'preserves the original shared retry code $code',
    async ({ failure, code }) => {
      const response = createRetryingCustomInference(
        {
          protocol: OPENAI_CHAT_COMPLETIONS,
          async *stream() {
            yield* [];
            throw failure;
          },
        },
        {} as CustomClient,
        {
          resolution: { model, config: {} },
          prompt: { messages: [{ role: 'user', content: 'hello' }] },
        },
        classifyClientError,
      );
      const failed = failures(response);
      await vi.runAllTimersAsync();
      const [completed, streamed] = await failed;
      expect(completed).toBe(streamed);
      expect((completed as ModelInferenceError).code).toBe(code);
    },
  );
});

describe('CustomModelProvider premature EOF through real transports', () => {
  it.each([
    {
      transport: new ChatCompletionsTransport(),
      api: 'chatCompletions',
      partial: [
        {
          id: 'first',
          model: 'm',
          choices: [
            {
              index: 0,
              delta: { reasoning_content: 'thinking' },
              finish_reason: null,
            },
          ],
        },
      ],
      success: [
        {
          id: 'second',
          model: 'm',
          choices: [
            { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
          ],
        },
      ],
    },
    {
      transport: new ResponsesTransport(),
      api: 'responses',
      partial: [
        { type: 'response.created', response: { id: 'first', model: 'm' } },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs',
          delta: 'thinking',
        },
      ],
      success: [
        { type: 'response.created', response: { id: 'second', model: 'm' } },
        {
          type: 'response.output_text.delta',
          output_index: 0,
          delta: 'answer',
        },
        { type: 'response.completed', response: {} },
      ],
    },
    {
      transport: new MessagesTransport(),
      api: 'messages',
      partial: [
        { type: 'message_start', message: { id: 'first', model: 'm' } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: 'thinking' },
        },
      ],
      success: [
        { type: 'message_start', message: { id: 'second', model: 'm' } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'answer' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ],
    },
  ])(
    'recovers truncated $api without mixing attempts',
    async ({ transport, api, partial, success }) => {
      const wire = vi
        .fn()
        .mockImplementationOnce(async function* () {
          yield* partial;
        })
        .mockImplementationOnce(async function* () {
          yield* success;
        });
      const client = {
        api: { inference: { [api]: { stream: wire } } },
      } as unknown as CustomClient;
      const h = setup(
        async function* () {
          yield* [];
        },
        transport,
        client,
      );
      const response = await h.execute();
      const collected = events(response);
      await vi.runAllTimersAsync();
      expect((await response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
      expect(wire).toHaveBeenCalledTimes(2);
      expect(
        (await collected).filter((event) => event.type === 'message_complete'),
      ).toHaveLength(1);
    },
  );
});

describe('CustomModelProvider nameless historical tool call', () => {
  type Wire = any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const pairedById = {
    calls: [
      ['call_bad', MISSING_TOOL_NAME],
      ['call_ok', 'Bash'],
    ],
    results: ['call_bad', 'call_ok'],
  };
  const messagesBlocks = (body: Wire) =>
    body.messages.flatMap((m: Wire) =>
      Array.isArray(m.content) ? m.content : [],
    );
  const geminiParts = (body: Wire) =>
    body.contents.flatMap((c: Wire) => c.parts);
  it.each([
    {
      transport: new ChatCompletionsTransport(),
      api: 'chatCompletions',
      success: [
        {
          id: 'm',
          model: 'm',
          choices: [
            { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
          ],
        },
      ],
      calls: (body: Wire) =>
        body.messages
          .flatMap((m: Wire) => m.tool_calls ?? [])
          .map((c: Wire) => [c.id, c.function.name]),
      results: (body: Wire) =>
        body.messages
          .filter((m: Wire) => m.role === 'tool')
          .map((m: Wire) => m.tool_call_id),
      expected: pairedById,
    },
    {
      transport: new ResponsesTransport(),
      api: 'responses',
      success: [
        { type: 'response.created', response: { id: 'm', model: 'm' } },
        {
          type: 'response.output_text.delta',
          output_index: 0,
          delta: 'answer',
        },
        { type: 'response.completed', response: {} },
      ],
      calls: (body: Wire) =>
        body.input
          .filter((i: Wire) => i.type === 'function_call')
          .map((i: Wire) => [i.call_id, i.name]),
      results: (body: Wire) =>
        body.input
          .filter((i: Wire) => i.type === 'function_call_output')
          .map((i: Wire) => i.call_id),
      expected: pairedById,
    },
    {
      transport: new MessagesTransport(),
      api: 'messages',
      success: [
        { type: 'message_start', message: { id: 'm', model: 'm' } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'answer' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ],
      calls: (body: Wire) =>
        messagesBlocks(body)
          .filter((b: Wire) => b.type === 'tool_use')
          .map((b: Wire) => [b.id, b.name]),
      results: (body: Wire) =>
        messagesBlocks(body)
          .filter((b: Wire) => b.type === 'tool_result')
          .map((b: Wire) => b.tool_use_id),
      expected: pairedById,
    },
    {
      transport: new GeminiTransport(),
      api: 'gemini',
      success: [
        {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'answer' }] },
              finishReason: 'STOP',
            },
          ],
        },
      ],
      // Gemini 没有调用 id，调用与结果只靠名称配对。
      calls: (body: Wire) =>
        geminiParts(body)
          .filter((p: Wire) => p.functionCall)
          .map((p: Wire) => p.functionCall.name),
      results: (body: Wire) =>
        geminiParts(body)
          .filter((p: Wire) => p.functionResponse)
          .map((p: Wire) => p.functionResponse.name),
      expected: {
        calls: [MISSING_TOOL_NAME, 'Bash'],
        results: [MISSING_TOOL_NAME, 'Bash'],
      },
    },
  ])(
    'sends a placeholder name with its paired result over $api',
    async ({ transport, api, success, calls, results, expected }) => {
      const wire = vi.fn(async function* (_body: Wire) {
        yield* success;
      });
      const client = {
        api: { inference: { [api]: { stream: wire } } },
      } as unknown as CustomClient;
      const h = setup(
        async function* () {
          yield* [];
        },
        transport,
        client,
      );
      const response = await h.provider.inference({
        ...h.input,
        prompt: buildModelPrompt(h.input.resolution, {
          messages: [
            { role: 'user', content: 'run' },
            {
              role: 'assistant',
              content: [],
              toolCalls: [
                { id: 'call_bad', name: '', arguments: '{}' },
                { id: 'call_ok', name: 'Bash', arguments: '{"command":"ls"}' },
              ],
            },
            {
              role: 'tool',
              toolCallId: 'call_bad',
              content: 'Tool "" not found.',
              isError: true,
            },
            { role: 'tool', toolCallId: 'call_ok', content: 'done' },
          ],
          tools: [],
        }),
      });
      const collected = events(response);
      await vi.runAllTimersAsync();
      await response.completed;
      await collected;

      expect(wire).toHaveBeenCalledTimes(1);
      const body = wire.mock.calls[0][0];
      expect(calls(body)).toEqual(expected.calls);
      expect(results(body)).toEqual(expected.results);
    },
  );
});

it('preserves HTTP 403/code 122 as a third-party auth failure', async () => {
  const pipeline = new CustomOutboundPipeline();
  const reply = CustomResponse.initial();
  reply.raw = new Response(
    JSON.stringify({ error: { code: '122', message: 'Forbidden' } }),
    { status: 403 },
  );
  const wire = vi.spyOn(pipeline, 'execute').mockResolvedValue(reply);
  const h = setup(
    async function* () {
      yield* [];
    },
    new ResponsesTransport(),
    { api: new CustomApiImpl(pipeline) },
  );
  const response = await h.execute();

  await expect(response.completed).rejects.toMatchObject({
    code: '122',
    status: 403,
    kind: 'auth',
  });
  expect(wire).toHaveBeenCalledTimes(1);
});
