/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Content,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { ModelsConfig } from '../models/modelsConfig.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import {
  collect,
  fnCall,
  modelChunk,
  modelText,
  streamOf,
} from '../test-utils/model-fixtures.js';
import {
  createHarness,
  send,
  textStream,
} from './llm-chat.retry-backoff.test-helper.js';
import { StreamEventType } from './llm-chat.js';

const local = 'http://127.0.0.1:8000/v1';
const cut = (text: string, usage?: GenerateContentResponseUsageMetadata) =>
  streamOf(
    modelChunk([{ text }], 'MAX_TOKENS', { candidatesTokenCount: 4, ...usage }),
  );
const rejection = (status: number, message = 'unsupported template flag') =>
  Object.assign(new Error(message), { status });

function setup(
  baseUrl = local,
  enabled = true,
  authType = 'openai',
  extraConfig: Record<string, unknown> = {},
) {
  const recordAssistantTurn = vi.fn();
  const getSessionId = vi.fn(() => 'session-a');
  const route = {
    baseUrl,
    authType,
    samplingParams: {} as { max_tokens?: number },
  };
  const getResolvedModel = vi.fn(() => ({
    capabilities: { openTurnContinuation: enabled },
  }));
  const { chat, generateContentStream: generate } = createHarness(
    route,
    {
      getSessionId,
      getModelsConfig: () => ({ getResolvedModel }),
      ...extraConfig,
    },
    { recordAssistantTurn } as unknown as ChatRecordingService,
  );
  const run = async () => collect(await send(chat, 'length'));
  const requests = () =>
    generate.mock.calls.map(
      ([r]) =>
        r as {
          contents: Content[];
          continueFinalMessage?: boolean;
          config: { maxOutputTokens: number };
        },
    );
  return {
    chat,
    route,
    getSessionId,
    generate,
    run,
    requests,
    recordAssistantTurn,
    getResolvedModel,
  };
}

afterEach(() => vi.useRealTimers());

describe('open-turn length recovery', () => {
  it('appends literal tokens across cuts and records the same single answer delivered live', async () => {
    const {
      chat,
      generate,
      run,
      requests,
      recordAssistantTurn,
      getResolvedModel,
    } = setup();
    const line = 'repeat this exact line  \n    ';
    generate
      .mockResolvedValueOnce(cut(line))
      .mockResolvedValueOnce(cut(line))
      .mockResolvedValueOnce(textStream('done'));
    const events = await run();
    expect(getResolvedModel).toHaveBeenCalledWith(
      'openai',
      'test-model',
      local,
    );
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      true,
      true,
    ]);
    for (const i of [1, 2]) {
      const { contents } = requests()[i]!;
      expect(contents.map((c) => c.role)).toEqual(['user', 'model']);
      expect(contents.at(-1)).toEqual(modelText(line.repeat(i)));
    }
    const delivered = events
      .flatMap((e) =>
        e.type === StreamEventType.CHUNK
          ? (e.value.candidates?.[0]?.content?.parts?.map((p) => p.text) ?? [])
          : [],
      )
      .join('');
    expect(delivered).toBe(line + line + 'done');
    expect(chat.getHistory().slice(1)).toEqual([modelText(delivered)]);
    expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: [{ text: delivered }],
        tokens: { candidatesTokenCount: 8 },
      }),
    );
  });

  it('records the latest prompt size and self-consistent totals across cuts', async () => {
    const { generate, run, recordAssistantTurn } = setup();
    generate
      .mockResolvedValueOnce(
        cut('one ', {
          promptTokenCount: 100,
          cachedContentTokenCount: 80,
          totalTokenCount: 104,
        }),
      )
      .mockResolvedValueOnce(
        cut('two ', {
          promptTokenCount: 104,
          cachedContentTokenCount: 100,
          totalTokenCount: 108,
        }),
      )
      .mockResolvedValueOnce(
        streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 108,
            cachedContentTokenCount: 104,
            candidatesTokenCount: 1,
            totalTokenCount: 109,
          }),
        ),
      );
    await run();
    expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        tokens: {
          promptTokenCount: 108,
          cachedContentTokenCount: 104,
          candidatesTokenCount: 9,
          totalTokenCount: 117,
        },
      }),
    );
    const recordedTokens = recordAssistantTurn.mock.calls[0]![0].tokens;
    expect(
      recordedTokens.totalTokenCount - recordedTokens.promptTokenCount,
    ).toBe(9);
  });

  it('drops an unsigned trailing thought before appending a tool call', async () => {
    const { chat, generate, run, requests } = setup();
    const visible = { text: 'Visible answer so far' };
    const tool = fnCall('write_file', { file_path: '/x' }, 'call_1');
    generate
      .mockResolvedValueOnce(
        streamOf(
          modelChunk(
            [visible, { text: 'partial reasoning', thought: true }],
            'MAX_TOKENS',
          ),
        ),
      )
      .mockResolvedValueOnce(streamOf(modelChunk([tool], 'STOP')));
    await run();
    expect(requests()[1]?.continueFinalMessage).toBe(true);
    expect(chat.getHistory().at(-1)?.parts).toEqual([visible, tool]);
  });

  it('looks up the selected entry even when extra_body overrides the wire model', async () => {
    const generationConfig = { extra_body: { model: 'wire-model' } };
    const models = new ModelsConfig({
      modelProvidersConfig: {
        openai: [
          {
            id: 'test-model',
            baseUrl: local,
            generationConfig,
            capabilities: { openTurnContinuation: true },
          },
        ],
      },
    });
    const { chat, generateContentStream } = createHarness(
      { baseUrl: local, ...generationConfig },
      { getModelsConfig: () => models },
    );
    generateContentStream
      .mockResolvedValueOnce(cut('start'))
      .mockResolvedValueOnce(textStream(' end'));
    await collect(await send(chat, 'length'));
    expect(generateContentStream.mock.calls[1]?.[0].continueFinalMessage).toBe(
      true,
    );
  });

  it.each([400, 422])(
    'falls back once on %i and disables prefill for the session',
    async (status) => {
      const { chat, generate, run, requests, recordAssistantTurn } = setup();
      generate
        .mockResolvedValueOnce(cut('one '))
        .mockRejectedValueOnce(rejection(status))
        .mockResolvedValueOnce(textStream('two'));
      await run();
      expect(requests().map((r) => r.continueFinalMessage)).toEqual([
        undefined,
        true,
        undefined,
      ]);
      expect(requests()[2]!.contents.at(-1)?.parts?.[0]?.text).toContain(
        'Output token limit hit',
      );
      expect(requests()[2]!.config.maxOutputTokens).toBeGreaterThan(
        requests()[0]!.config.maxOutputTokens,
      );
      expect(requests()[1]!.config.maxOutputTokens).toBe(
        requests()[0]!.config.maxOutputTokens,
      );
      expect(chat.getHistory().slice(1)).toEqual([modelText('one two')]);
      expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: [{ text: 'one two' }] }),
      );
      generate
        .mockResolvedValueOnce(cut('third'))
        .mockResolvedValueOnce(cut('third'))
        .mockResolvedValueOnce(textStream(' last'));
      await run();
      expect(
        requests()
          .slice(3)
          .map((r) => r.continueFinalMessage),
      ).toEqual([undefined, undefined, undefined]);
      expect(requests().at(-1)?.contents.at(-1)?.parts?.[0]?.text).toContain(
        'Output token limit hit',
      );
    },
  );

  it('scopes a rejection to one endpoint and resets it for a new session', async () => {
    const { generate, run, requests, route, getSessionId } = setup();
    generate
      .mockResolvedValueOnce(cut('a'))
      .mockRejectedValueOnce(rejection(400))
      .mockResolvedValueOnce(textStream(' end'));
    await run();
    expect(requests()[1]?.continueFinalMessage).toBe(true);
    route.baseUrl = 'http://localhost:8001/v1';
    generate
      .mockResolvedValueOnce(cut('b'))
      .mockResolvedValueOnce(textStream(' end'));
    await run();
    expect(requests().at(-1)?.continueFinalMessage).toBe(true);
    route.baseUrl = local;
    getSessionId.mockReturnValue('session-b');
    generate
      .mockResolvedValueOnce(cut('a again'))
      .mockResolvedValueOnce(textStream(' end'));
    await run();
    expect(requests().at(-1)?.continueFinalMessage).toBe(true);
  });

  it('keeps prefill enabled after a 400 mid-stream', async () => {
    const { generate, run, requests } = setup();
    generate.mockResolvedValueOnce(cut('start')).mockResolvedValueOnce(
      (async function* () {
        yield modelChunk([{ text: 'partial' }]);
        throw rejection(400);
      })(),
    );
    await run();
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      true,
    ]);
    generate
      .mockResolvedValueOnce(cut('next'))
      .mockResolvedValueOnce(textStream(' end'));
    await run();
    expect(requests().at(-1)?.continueFinalMessage).toBe(true);
  });

  it('skips open-turn recovery with a user max_tokens override', async () => {
    const { generate, run, requests, route, getResolvedModel } = setup();
    route.samplingParams.max_tokens = 1024;
    generate.mockResolvedValueOnce(cut('limited'));
    await run();
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([undefined]);
    expect(getResolvedModel).not.toHaveBeenCalled();
  });

  it('keeps the partial on context overflow and permits the next prefill', async () => {
    const { chat, generate, run, requests } = setup();
    generate
      .mockResolvedValueOnce(cut('first'))
      .mockRejectedValueOnce(rejection(400, 'maximum context length exceeded'));
    await run();
    expect(chat.getHistory().at(-1)).toEqual(modelText('first'));
    generate
      .mockResolvedValueOnce(cut('second'))
      .mockResolvedValueOnce(textStream(' end'));
    await run();
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      true,
      undefined,
      true,
    ]);
  });

  it.each([
    [local, false, 'openai'],
    ['https://api.openai.com/v1', true, 'openai'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', true, 'openai'],
    ['https://openrouter.ai/api/v1', true, 'openai'],
    ['https://vllm.example.com/v1', true, 'openai'],
    [local, true, 'openai-responses'],
    [local, true, 'gemini'],
    [local, true, 'anthropic'],
  ] as const)(
    'retains normal recovery for %s, enabled=%s, protocol=%s',
    async (url, enabled, auth) => {
      const { generate, run, requests } = setup(url, enabled, auth);
      generate
        .mockResolvedValueOnce(cut('a'))
        .mockResolvedValueOnce(cut('b'))
        .mockResolvedValueOnce(textStream('c'));
      await run();
      expect(requests().map((r) => r.continueFinalMessage)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(requests()[2]!.contents.at(-1)?.parts?.[0]?.text).toContain(
        'Output token limit hit',
      );
    },
  );

  it('skips prefill for one turn when a pending REPL notice appends a trailing user message', async () => {
    const repl = {
      resumeNoticePending: true,
      getCompactedBindingNames: () => '',
    };
    const { chat, generate, requests } = setup(local, true, 'openai', {
      getCodeModeSession: () => repl,
    });
    generate
      .mockResolvedValueOnce(cut('first'))
      .mockResolvedValueOnce(textStream(' rest'));
    await collect(
      await chat.sendMessageStream(
        'test-model',
        { message: 'test' },
        'repl-notice',
        undefined,
        { isSessionTurn: true },
      ),
    );
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      undefined,
    ]);
    expect(requests()[1]?.contents.at(-1)?.parts?.[0]?.text).toContain(
      'Output token limit hit',
    );
  });

  it('does not disable prefill on a transient HTTP 500 error', async () => {
    vi.useFakeTimers();
    const { generate, run, requests, recordAssistantTurn } = setup();
    generate
      .mockResolvedValueOnce(cut('first '))
      .mockRejectedValueOnce(rejection(500, 'internal server error'))
      .mockResolvedValueOnce(textStream('done'));
    const turn1 = run();
    await vi.runAllTimersAsync();
    await turn1;
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      true,
      true,
    ]);
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    generate
      .mockResolvedValueOnce(cut('next '))
      .mockResolvedValueOnce(textStream('end'));
    await run();
    expect(requests().at(-1)?.continueFinalMessage).toBe(true);
  });

  it.each(
    [
      [{ text: 'thought', thought: true }],
      [{ text: 'partial' }, fnCall('write_file', { file_path: '/x' })],
    ].map((parts) => ({ parts })),
  )('does not prefill a thought or tool cutoff $parts', async ({ parts }) => {
    const { chat, generate, run, requests } = setup();
    generate
      .mockResolvedValueOnce(streamOf(modelChunk(parts, 'MAX_TOKENS')))
      .mockResolvedValueOnce(textStream('restart'));
    await run();
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      undefined,
    ]);
    expect(requests()[1]!.config.maxOutputTokens).toBeGreaterThan(
      requests()[0]!.config.maxOutputTokens,
    );
    expect(requests()[1]!.contents).toEqual([
      { role: 'user', parts: [{ text: 'test' }] },
    ]);
    expect(chat.getHistory()).toEqual([
      { role: 'user', parts: [{ text: 'test' }] },
      modelText('restart'),
    ]);
  });

  it('flushes the accumulated answer when the recovery budget runs out', async () => {
    const { chat, generate, run, requests, recordAssistantTurn } = setup();
    generate.mockImplementation(() => cut('repeated '));
    await run();
    expect(requests()).toHaveLength(4);
    expect(chat.getHistory().slice(1)).toEqual([
      modelText('repeated '.repeat(4)),
    ]);
    expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: chat.getHistory().at(-1)?.parts }),
    );
  });

  it('keeps the delivered continuation on cancellation', async () => {
    const { chat, generate, recordAssistantTurn } = setup();
    const controller = new AbortController();
    generate
      .mockResolvedValueOnce(cut('first '))
      .mockResolvedValueOnce(textStream('partial'));
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test', config: { abortSignal: controller.signal } },
      'cancel',
    );
    for await (const event of stream) {
      if (
        event.type === StreamEventType.CHUNK &&
        event.value.candidates?.[0]?.content?.parts?.[0]?.text === 'partial'
      ) {
        controller.abort();
        break;
      }
    }
    expect(chat.getHistory().slice(1)).toEqual([modelText('first partial')]);
    expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: [{ text: 'first partial' }] }),
    );
  });

  it('keeps the transport nudge on a dropped stream', async () => {
    vi.useFakeTimers();
    const { generate, run, requests, getResolvedModel } = setup();
    generate
      .mockResolvedValueOnce(
        (async function* () {
          yield modelChunk([{ text: 'visible' }]);
          throw Object.assign(new TypeError('terminated'), {
            cause: Object.assign(new Error('other side closed'), {
              code: 'UND_ERR_SOCKET',
            }),
          });
        })(),
      )
      .mockResolvedValueOnce(textStream(' tail'));
    const result = run();
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(getResolvedModel).toHaveBeenCalledTimes(1);
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      undefined,
    ]);
    expect(requests()[1]?.contents.at(-1)?.parts?.[0]?.text).toContain(
      'The connection dropped mid-response',
    );
  });
});
