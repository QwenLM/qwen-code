/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FinishReason,
  GenerateContentResponse,
  type Candidate,
  type Part,
} from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { AnthropicContentGenerator } from './anthropicContentGenerator/anthropicContentGenerator.js';
import type { ContentGenerator } from './contentGenerator.js';
import { OpenAIContentGenerator } from './openaiContentGenerator/openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './openaiContentGenerator/provider/default.js';
import { mergeDecodedText } from './stream-text-merging.js';
import { setToolCallPreparations } from './tool-call-preparation.js';

const { runtimeFetch } = vi.hoisted(() => ({
  runtimeFetch: vi.fn<typeof globalThis.fetch>(),
}));
vi.mock('../utils/runtimeFetchOptions.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildRuntimeFetchOptions: () => ({ fetch: runtimeFetch }),
}));

function response(parts: Part[], extra: Partial<Candidate> = {}) {
  const value = new GenerateContentResponse();
  value.responseId = 'r1';
  value.candidates = [
    { content: { role: 'model', parts }, index: 0, ...extra },
  ];
  return value;
}
const text = (value: string) => response([{ text: value }]);
const thought = (value: string) => response([{ text: value, thought: true }]);
const nextLoop = () => new Promise((resolve) => setImmediate(resolve));

async function* from(...items: Array<GenerateContentResponse | Error | 'gap'>) {
  for (const item of items) {
    if (item === 'gap') await new Promise((resolve) => setTimeout(resolve, 5));
    else if (item instanceof Error) throw item;
    else yield item;
  }
}

async function collect(stream: AsyncGenerator<GenerateContentResponse>) {
  const responses: GenerateContentResponse[] = [];
  let error: unknown;
  try {
    for await (const value of stream) responses.push(value);
  } catch (caught) {
    error = caught;
  }
  const parts = responses.map((r) => r.candidates?.[0]?.content?.parts);
  return { responses, parts, error };
}

describe('mergeDecodedText', () => {
  it('joins decoded text and leaves the source responses as they were', async () => {
    const source = [text('a'), text('b'), text('c')];

    const { responses } = await collect(
      mergeDecodedText(from(...source), vi.fn()),
    );

    expect(responses).toHaveLength(1);
    expect(responses[0]).toBeInstanceOf(GenerateContentResponse);
    expect(responses[0]).toMatchObject({ responseId: 'r1', text: 'abc' });
    expect(source.map((r) => r.text)).toEqual(['a', 'b', 'c']);
  });

  it('hands text on without waiting for more', async () => {
    const { parts } = await collect(
      mergeDecodedText(
        from(text('a'), text('b'), 'gap', text('c'), 'gap', text('d')),
        vi.fn(),
      ),
    );

    expect(parts).toEqual([[{ text: 'ab' }], [{ text: 'c' }], [{ text: 'd' }]]);
  });

  it('keeps thoughts apart from text, in order', async () => {
    const { parts } = await collect(
      mergeDecodedText(
        from(thought('a'), thought('b'), text('c'), text('d'), thought('e')),
        vi.fn(),
      ),
    );

    expect(parts).toEqual([
      [{ text: 'ab', thought: true }],
      [{ text: 'cd' }],
      [{ text: 'e', thought: true }],
    ]);
  });

  it('passes every other response through as the same object', async () => {
    const withUsage = text('usage');
    withUsage.usageMetadata = { totalTokenCount: 1 };
    const withPreparation = text('preparation');
    setToolCallPreparations(withPreparation, [{ callId: 'c', toolName: 't' }]);
    const twoCandidates = text('candidates');
    twoCandidates.candidates!.push({ index: 1 });
    const others = [
      withUsage,
      withPreparation,
      twoCandidates,
      response([{ text: 'signed', thoughtSignature: 's' }]),
      response([{ text: 'two' }, { text: 'parts' }]),
      response([{ functionCall: { name: 't', args: {} } }]),
      response([]),
      response([{ text: 'end' }], { finishReason: FinishReason.STOP }),
    ];

    const { responses } = await collect(
      mergeDecodedText(from(...others.flatMap((r) => [text('x'), r])), vi.fn()),
    );

    expect(responses.filter((_, i) => i % 2 === 0).map((r) => r.text)).toEqual(
      others.map(() => 'x'),
    );
    responses
      .filter((_, i) => i % 2 === 1)
      .forEach((r, i) => expect(r).toBe(others[i]));
  });

  it('hands on the text before a failure, then raises the same failure', async () => {
    const failure = new Error('cut');

    const { parts, error } = await collect(
      mergeDecodedText(from(text('a'), text('b'), failure), vi.fn()),
    );

    expect(parts).toEqual([[{ text: 'ab' }]]);
    expect(error).toBe(failure);
  });

  it('ends the open read when the consumer leaves early', async () => {
    const abort = new AbortController();
    const closed = vi.fn();
    async function* silent() {
      try {
        yield text('a');
        await new Promise((_, reject) => {
          abort.signal.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        });
      } finally {
        closed();
      }
    }

    for await (const value of mergeDecodedText(silent(), () => abort.abort())) {
      expect(value.text).toBe('a');
      await nextLoop();
      break;
    }
    await nextLoop();

    expect(closed).toHaveBeenCalledOnce();
  });

  it('does not hold a consumer that leaves when the read outlives the abort', async () => {
    async function* stuck() {
      yield text('a');
      await new Promise(() => {});
    }
    const abort = vi.fn();

    for await (const value of mergeDecodedText(stuck(), abort)) {
      expect(value.text).toBe('a');
      break;
    }

    expect(abort).toHaveBeenCalledOnce();
  });

  it('closes a source that already holds the next response', async () => {
    const closed = vi.fn();
    async function* source() {
      try {
        yield text('a');
        yield response([{ functionCall: { name: 't', args: {} } }]);
      } finally {
        closed();
      }
    }

    for await (const value of mergeDecodedText(source(), vi.fn())) {
      expect(value.text).toBe('a');
      break;
    }

    expect(closed).toHaveBeenCalledOnce();
  });
});

describe('text merging in the content generators', () => {
  const openaiFrame = (content: string) =>
    `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
  const anthropicFrame = (type: string, rest: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
  const settings = {
    apiKey: 'k',
    baseUrl: 'https://provider.example/v1',
    model: 'm',
    maxRetries: 0,
  };
  const config = (batches: boolean) =>
    ({
      getCliVersion: () => 'test',
      getProxy: () => undefined,
      getSessionId: () => 's',
      getStaticSystemPrefix: () => undefined,
      batchesStreamReads: () => batches,
    }) as unknown as Config;
  const generators: Array<
    [string, string[], (batches: boolean) => ContentGenerator]
  > = [
    [
      'OpenAI-compatible',
      [openaiFrame('a'), openaiFrame('b'), openaiFrame('c')],
      (batches) =>
        new OpenAIContentGenerator(
          settings,
          config(batches),
          new DefaultOpenAICompatibleProvider(settings, config(batches)),
        ),
    ],
    [
      'Anthropic',
      [
        anthropicFrame('message_start', {
          message: { id: 'm', content: [], model: 'm' },
        }),
        anthropicFrame('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
        ...['a', 'b', 'c'].map((value) =>
          anthropicFrame('content_block_delta', {
            index: 0,
            delta: { type: 'text_delta', text: value },
          }),
        ),
        // This SDK holds the last frame of a read until the next read.
        anthropicFrame('ping', {}),
      ],
      (batches) => new AnthropicContentGenerator(settings, config(batches)),
    ],
  ];

  it.each(generators)(
    '%s joins text only when the host batches reads, and can be left early',
    async (_name, frames, create) => {
      const seen: Array<string | undefined> = [];
      for (const batches of [false, true]) {
        let signal: AbortSignal | null | undefined;
        runtimeFetch.mockImplementationOnce(async (_input, init) => {
          signal = init?.signal;
          // One read holds every frame, and the provider then stays silent.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(frames.join('')));
                signal?.addEventListener('abort', () =>
                  controller.error(signal?.reason),
                );
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        });
        const stream = await create(batches).generateContentStream(
          { model: 'm', contents: 'hi' },
          'prompt',
        );
        for await (const value of stream) {
          seen.push(value.text);
          break;
        }
        expect(signal?.aborted).toBe(true);
      }

      expect(seen).toEqual(['a', 'abc']);
    },
  );
});
