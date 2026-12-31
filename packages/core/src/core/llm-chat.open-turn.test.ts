/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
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
const cut = (text: string) =>
  streamOf(modelChunk([{ text }], 'MAX_TOKENS', { candidatesTokenCount: 4 }));
const rejection = (status: number, message = 'unsupported template flag') =>
  Object.assign(new Error(message), { status });

function setup(baseUrl = local, enabled = true, authType = 'openai') {
  const recordAssistantTurn = vi.fn();
  const getResolvedModel = vi.fn(() => ({
    capabilities: { openTurnContinuation: enabled },
  }));
  const { chat, generateContentStream: generate } = createHarness(
    { baseUrl, authType },
    { getModelsConfig: () => ({ getResolvedModel }) },
    { recordAssistantTurn } as unknown as ChatRecordingService,
  );
  const run = async () => collect(await send(chat, 'length'));
  const requests = () =>
    generate.mock.calls.map(
      ([r]) => r as { contents: Content[]; continueFinalMessage?: boolean },
    );
  return {
    chat,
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

  it.each(
    [
      [{ text: 'thought', thought: true }],
      [{ text: 'partial' }, fnCall('write_file', { file_path: '/x' })],
    ].map((parts) => ({ parts })),
  )('does not prefill a thought or tool cutoff $parts', async ({ parts }) => {
    const { generate, run, requests } = setup();
    generate
      .mockResolvedValueOnce(streamOf(modelChunk(parts, 'MAX_TOKENS')))
      .mockResolvedValueOnce(textStream('restart'));
    await run();
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      undefined,
    ]);
    expect(requests()[1]?.contents.at(-1)?.role).toBe('user');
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
    const { generate, run, requests } = setup();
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
    expect(requests().map((r) => r.continueFinalMessage)).toEqual([
      undefined,
      undefined,
    ]);
    expect(requests()[1]?.contents.at(-1)?.parts?.[0]?.text).toContain(
      'The connection dropped mid-response',
    );
  });
});
