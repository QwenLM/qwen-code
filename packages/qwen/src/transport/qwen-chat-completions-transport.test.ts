/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsTransport,
  type CustomClient,
  type ModelStreamEvent,
  type ModelStreamRequest,
  type ModelTransport,
} from '@qwen-code/core';
import type { FrameworkMode } from '@qwen-code/cli/framework';
import type { SettingsService } from '@qwen-code/resource';
import { createQwenFramework } from '../framework-factory.js';
import {
  applyLegacyBodyOverrides,
  QwenChatCompletionsTransport,
  withQwenModelTransports,
} from './qwen-chat-completions-transport.js';
import { resolveLegacyGenerationOverrides } from '../legacy-providers.js';

function createRequest(
  withTools = true,
  options?: {
    toolChoice?: ModelStreamRequest['prompt']['toolChoice'];
    tools?: ModelStreamRequest['prompt']['tools'];
  },
): ModelStreamRequest {
  return {
    resolution: {
      model: {
        source: 'openai',
        key: 'test-model',
        capabilities: {
          vision: false,
          tools: true,
          reasoning: { supported: false },
        },
      },
      config: {},
    },
    prompt: {
      messages: [{ role: 'user', content: 'run a command' }],
      ...(withTools
        ? {
            tools: options?.tools ?? [
              {
                name: 'Bash',
                description: 'Run shell command',
                parameters: { type: 'object' },
              },
            ],
          }
        : {}),
      ...(options?.toolChoice !== undefined
        ? { toolChoice: options.toolChoice }
        : {}),
    },
  } as unknown as ModelStreamRequest;
}

function createFakeClient(
  chunks: ReadonlyArray<Record<string, unknown>>,
): CustomClient {
  return {
    endpointOrigin: 'https://example.invalid',
    api: {
      inference: {
        chatCompletions: {
          async *stream() {
            for (const chunk of chunks) {
              yield chunk;
            }
          },
        },
      },
    },
  } as unknown as CustomClient;
}

async function collectEvents(
  iterable: AsyncIterable<ModelStreamEvent>,
): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe('QwenChatCompletionsTransport', () => {
  it('recovers XML <tool_call> text into tool_use blocks and switches stopReason to tool_use', async () => {
    const transport = new QwenChatCompletionsTransport();
    const client = createFakeClient([
      {
        id: 'cmpl-1',
        model: 'test-model',
        choices: [
          { index: 0, delta: { content: '<tool' }, finish_reason: null },
        ],
      },
      {
        id: 'cmpl-1',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {
              content:
                '_call>\n<function=Bash>\n<parameter=command>gh issue view 23707</parameter>\n</function>\n</tool_call>',
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-1',
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 25 },
      },
    ]);

    const events = await collectEvents(
      transport.stream(client, createRequest()),
    );

    // No empty or raw-XML text block should leak downstream.
    const textEvents = events.filter(
      (e) =>
        (e.type === 'content_block_start' && e.contentBlock.type === 'text') ||
        (e.type === 'content_block_delta' && e.delta.type === 'text_delta'),
    );
    expect(textEvents).toEqual([]);

    const toolStart = events.find(
      (e) =>
        e.type === 'content_block_start' && e.contentBlock.type === 'tool_use',
    );
    expect(toolStart).toBeDefined();
    expect(
      toolStart?.type === 'content_block_start' &&
        toolStart.contentBlock.type === 'tool_use' &&
        toolStart.contentBlock.name,
    ).toBe('Bash');
    expect(
      toolStart?.type === 'content_block_start' &&
        toolStart.contentBlock.type === 'tool_use' &&
        toolStart.contentBlock.id,
    ).toMatch(/^xml-recovered-0-\d+$/);

    const toolDelta = events.find(
      (e) =>
        e.type === 'content_block_delta' && e.delta.type === 'input_json_delta',
    );
    expect(
      toolDelta?.type === 'content_block_delta' &&
        toolDelta.delta.type === 'input_json_delta'
        ? JSON.parse(toolDelta.delta.partial_json)
        : undefined,
    ).toEqual({ command: 'gh issue view 23707' });

    const messageDelta = events.find((e) => e.type === 'message_delta');
    expect(messageDelta).toEqual({
      type: 'message_delta',
      delta: { stopReason: 'tool_use' },
      usage: { inputTokens: 100, outputTokens: 25 },
    });
    expect(events[events.length - 1]).toEqual({ type: 'message_stop' });
  });

  it('streams normal prose immediately before holding a split XML opener and keeps thinking + prose intact', async () => {
    const transport = new QwenChatCompletionsTransport();
    const client = createFakeClient([
      {
        id: 'cmpl-2',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: { reasoning_content: 'Need to inspect git status.' },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-2',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: { content: 'Checking repo now.\n<func' },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-2',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {
              content:
                'tion=Bash>\n<parameter=command>git status</parameter>\n</function>',
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-2',
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ]);

    const seen: ModelStreamEvent[] = [];
    let sawProseBeforeStreamEnded = false;
    for await (const event of transport.stream(client, createRequest())) {
      seen.push(event);
      if (
        event.type === 'content_block_delta' &&
        event.delta.type === 'text_delta' &&
        event.delta.text.includes('Checking repo now.')
      ) {
        sawProseBeforeStreamEnded = true;
      }
    }

    expect(sawProseBeforeStreamEnded).toBe(true);
    const emittedText = seen
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');
    expect(emittedText).toBe('Checking repo now.\n');

    // Indices should be strictly contiguous: 0 (thinking), 1 (text), 2 (tool_use)
    const starts = seen
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_start' }> =>
          e.type === 'content_block_start',
      )
      .map((e) => ({ index: e.index, type: e.contentBlock.type }));
    expect(starts).toEqual([
      { index: 0, type: 'thinking' },
      { index: 1, type: 'text' },
      { index: 2, type: 'tool_use' },
    ]);
  });

  it('flushes held text verbatim when XML appears inside a fenced code block', async () => {
    const transport = new QwenChatCompletionsTransport();
    const markdown =
      'Example:\n```xml\n<tool_call>\n<function=Bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>\n```';
    const client = createFakeClient([
      {
        id: 'cmpl-3',
        model: 'test-model',
        choices: [
          { index: 0, delta: { content: markdown }, finish_reason: null },
        ],
      },
      {
        id: 'cmpl-3',
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ]);

    const events = await collectEvents(
      transport.stream(client, createRequest()),
    );
    const text = events
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');

    expect(text).toBe(markdown);
    expect(
      events.some(
        (e) =>
          e.type === 'content_block_start' &&
          e.contentBlock.type === 'tool_use',
      ),
    ).toBe(false);
    expect(events.find((e) => e.type === 'message_delta')).toEqual({
      type: 'message_delta',
      delta: { stopReason: 'end_turn' },
    });
  });

  it('does not recover when tools are undeclared, native tool_use exists, or stopReason is max_tokens', async () => {
    const transport = new QwenChatCompletionsTransport();
    const xmlText =
      '<tool_call>\n<function=Bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>';

    // 1. No declared tools
    const noToolsEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-no-tools',
            model: 'test-model',
            choices: [
              { index: 0, delta: { content: xmlText }, finish_reason: 'stop' },
            ],
          },
        ]),
        createRequest(false),
      ),
    );
    expect(
      noToolsEvents.some(
        (e) =>
          e.type === 'content_block_start' &&
          e.contentBlock.type === 'tool_use',
      ),
    ).toBe(false);
    expect(
      noToolsEvents
        .filter(
          (
            e,
          ): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
            e.type === 'content_block_delta' && e.delta.type === 'text_delta',
        )
        .map((e) => e.delta.text)
        .join(''),
    ).toBe(xmlText);

    // 2. max_tokens truncation
    const maxTokensEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-max',
            model: 'test-model',
            choices: [
              {
                index: 0,
                delta: { content: xmlText },
                finish_reason: 'length',
              },
            ],
          },
        ]),
        createRequest(true),
      ),
    );
    expect(
      maxTokensEvents.some(
        (e) =>
          e.type === 'content_block_start' &&
          e.contentBlock.type === 'tool_use',
      ),
    ).toBe(false);
    expect(
      maxTokensEvents
        .filter(
          (
            e,
          ): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
            e.type === 'content_block_delta' && e.delta.type === 'text_delta',
        )
        .map((e) => e.delta.text)
        .join(''),
    ).toBe(xmlText);
    expect(maxTokensEvents.find((e) => e.type === 'message_delta')).toEqual({
      type: 'message_delta',
      delta: { stopReason: 'max_tokens' },
    });

    // 3. Native tool_use already present
    const nativeToolEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-native',
            model: 'test-model',
            choices: [
              { index: 0, delta: { content: xmlText }, finish_reason: null },
            ],
          },
          {
            id: 'cmpl-native',
            model: 'test-model',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_native_1',
                      type: 'function',
                      function: {
                        name: 'Read',
                        arguments: '{"file_path":"a"}',
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ]),
        createRequest(true),
      ),
    );
    const toolStarts = nativeToolEvents.filter(
      (e): e is Extract<ModelStreamEvent, { type: 'content_block_start' }> =>
        e.type === 'content_block_start' && e.contentBlock.type === 'tool_use',
    );
    expect(toolStarts).toHaveLength(1);
    expect(
      toolStarts[0].contentBlock.type === 'tool_use' &&
        toolStarts[0].contentBlock.id,
    ).toBe('call_native_1');
  });

  it('keeps prose after a recovered call when streamed prose holds a 3+ newline run', async () => {
    const transport = new QwenChatCompletionsTransport();
    const lead = 'A' + '\n'.repeat(3) + 'B ';
    const client = createFakeClient([
      {
        id: 'cmpl-ws',
        model: 'test-model',
        choices: [{ index: 0, delta: { content: lead }, finish_reason: null }],
      },
      {
        id: 'cmpl-ws',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {
              content:
                '<tool_call>\n<function=Bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>' +
                ' C',
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-ws',
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ]);

    const events = await collectEvents(
      transport.stream(client, createRequest()),
    );
    const text = events
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');

    // Recovery used to collapse the 3-newline run that had already been
    // streamed, so the prefix match failed and the prose after the call was
    // dropped. Both the run and the trailing prose must survive verbatim.
    expect(text).toBe(lead + ' C');
    expect(
      events.some(
        (e) =>
          e.type === 'content_block_start' &&
          e.contentBlock.type === 'tool_use',
      ),
    ).toBe(true);
  });

  it('carries pendingPrefix across interleaved reasoning blocks without leaking XML or dropping trailing prose', async () => {
    const transport = new QwenChatCompletionsTransport();
    const client = createFakeClient([
      {
        id: 'cmpl-r',
        model: 'test-model',
        choices: [
          { index: 0, delta: { content: 'pre <inv' }, finish_reason: null },
        ],
      },
      {
        id: 'cmpl-r',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: { reasoning_content: 'thinking mid-turn' },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-r',
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {
              content:
                'oke name="Bash"><parameter=command>ls</parameter></invoke> mid and done',
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'cmpl-r',
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ]);

    const events = await collectEvents(
      transport.stream(client, createRequest()),
    );
    const text = events
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');
    expect(text).toBe('pre  mid and done');
    const toolStarts = events.filter(
      (e): e is Extract<ModelStreamEvent, { type: 'content_block_start' }> =>
        e.type === 'content_block_start' && e.contentBlock.type === 'tool_use',
    );
    expect(toolStarts).toHaveLength(1);
    expect(
      toolStarts[0].contentBlock.type === 'tool_use' &&
        toolStarts[0].contentBlock.name,
    ).toBe('Bash');
  });

  it('skips recovery when toolChoice is none and preserves string-typed JSON params using declared tool schemas', async () => {
    const transport = new QwenChatCompletionsTransport();
    const xmlText =
      '<invoke name="Write"><parameter name="file_path">a.json</parameter><parameter name="content">{"a":1}</parameter></invoke>';
    const noneEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-none',
            model: 'test-model',
            choices: [
              { index: 0, delta: { content: xmlText }, finish_reason: 'stop' },
            ],
          },
        ]),
        createRequest(true, { toolChoice: 'none' }),
      ),
    );
    expect(
      noneEvents.some(
        (e) =>
          e.type === 'content_block_start' &&
          e.contentBlock.type === 'tool_use',
      ),
    ).toBe(false);
    expect(
      noneEvents
        .filter(
          (
            e,
          ): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
            e.type === 'content_block_delta' && e.delta.type === 'text_delta',
        )
        .map((e) => e.delta.text)
        .join(''),
    ).toBe(xmlText);

    const schemaEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-schema',
            model: 'test-model',
            choices: [
              { index: 0, delta: { content: xmlText }, finish_reason: 'stop' },
            ],
          },
        ]),
        createRequest(true, {
          tools: [
            {
              name: 'Write',
              parameters: {
                type: 'object',
                properties: {
                  file_path: { type: 'string' },
                  content: { type: 'string' },
                },
              },
            },
          ],
        }),
      ),
    );
    const toolDelta = schemaEvents.find(
      (e) =>
        e.type === 'content_block_delta' && e.delta.type === 'input_json_delta',
    );
    expect(
      toolDelta?.type === 'content_block_delta' &&
        toolDelta.delta.type === 'input_json_delta'
        ? JSON.parse(toolDelta.delta.partial_json)
        : undefined,
    ).toEqual({ file_path: 'a.json', content: '{"a":1}' });
  });

  it('flushes buffered text when a stream ends without finish_reason or throws mid-stream', async () => {
    const transport = new QwenChatCompletionsTransport();
    const noFinishEvents = await collectEvents(
      transport.stream(
        createFakeClient([
          {
            id: 'cmpl-nofinish',
            model: 'test-model',
            choices: [
              {
                index: 0,
                delta: { content: 'hello <func' },
                finish_reason: null,
              },
            ],
          },
        ]),
        createRequest(),
      ),
    );
    const noFinishText = noFinishEvents
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');
    expect(noFinishText).toBe('hello <func');
    expect(noFinishEvents.some((e) => e.type === 'content_block_stop')).toBe(
      true,
    );

    const failingClient = {
      endpointOrigin: 'https://example.invalid',
      api: {
        inference: {
          chatCompletions: {
            async *stream() {
              yield {
                id: 'cmpl-err',
                model: 'test-model',
                choices: [
                  {
                    index: 0,
                    delta: { content: 'Format: <function=Bash>partial' },
                    finish_reason: null,
                  },
                ],
              };
              throw new Error('socket hang up');
            },
          },
        },
      },
    } as unknown as CustomClient;
    const partialEvents: ModelStreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of transport.stream(
        failingClient,
        createRequest(),
      )) {
        partialEvents.push(event);
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('socket hang up');
    const partialText = partialEvents
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: 'content_block_delta' }> =>
          e.type === 'content_block_delta' && e.delta.type === 'text_delta',
      )
      .map((e) => e.delta.text)
      .join('');
    expect(partialText).toBe('Format: <function=Bash>partial');
  });

  it('replaces ChatCompletionsTransport while preserving other transports in withQwenModelTransports', () => {
    const otherTransport = {
      protocol: 'anthropic_messages',
      async *stream() {},
    } as unknown as ModelTransport;
    const replaced = withQwenModelTransports([
      new ChatCompletionsTransport(),
      otherTransport,
    ]);
    expect(replaced[0]).toBeInstanceOf(QwenChatCompletionsTransport);
    expect(replaced[1]).toBe(otherTransport);
  });

  it.each<FrameworkMode>([
    'tui',
    'acp',
    'sdk',
    'headless',
    'daemon',
    'remoteWorker',
    'command',
  ])(
    'wires QwenChatCompletionsTransport into %s framework via createQwenFramework',
    async (mode) => {
      const framework = await createQwenFramework(
        new AbortController().signal,
        {} as unknown as SettingsService,
        mode,
        { argv: {}, settings: { merged: {} } } as unknown as Parameters<
          typeof createQwenFramework
        >[3],
      );
      const transports = (
        framework as unknown as {
          createModelTransports(): readonly ModelTransport[];
        }
      ).createModelTransports();
      expect(
        transports.some((t) => t instanceof QwenChatCompletionsTransport),
      ).toBe(true);
    },
  );

  it('merges legacy samplingParams and extra_body with extra_body precedence and protected wire fields', () => {
    const baseReq = {
      model: 'real-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      max_tokens: 4096,
      temperature: 0.7,
    };
    const merged = applyLegacyBodyOverrides(baseReq, {
      samplingParams: {
        temperature: 0.2,
        top_p: 0.8,
        max_completion_tokens: 1024,
        model: 'spoofed-model',
        stream: false,
      },
      extraBody: {
        temperature: 0.35,
        enable_thinking: false,
        chat_template_kwargs: { thinking: false },
        messages: [],
      },
    });
    expect(merged).toEqual({
      model: 'real-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      temperature: 0.35,
      top_p: 0.8,
      max_completion_tokens: 1024,
      enable_thinking: false,
      chat_template_kwargs: { thinking: false },
    });
    expect(merged).not.toHaveProperty('max_tokens');
  });

  it('forwards legacy samplingParams and extra_body on both tool-enabled and tool-free turns', async () => {
    for (const withTools of [true, false]) {
      const capturedReqs: Array<Record<string, unknown>> = [];
      const baseClient = createFakeClient([
        {
          id: 'cmpl-override',
          model: 'test-model',
          choices: [
            { index: 0, delta: { content: 'ok' }, finish_reason: 'stop' },
          ],
        },
      ]);
      const originalStream = baseClient.api.inference.chatCompletions.stream;
      const client = {
        ...baseClient,
        api: {
          ...baseClient.api,
          inference: {
            ...baseClient.api.inference,
            chatCompletions: {
              ...baseClient.api.inference.chatCompletions,
              stream: (req: unknown, opts: unknown) => {
                capturedReqs.push(req as Record<string, unknown>);
                return originalStream(
                  req as Parameters<typeof originalStream>[0],
                  opts as Parameters<typeof originalStream>[1],
                );
              },
            },
          },
        },
      } as unknown as CustomClient;

      const transport = new QwenChatCompletionsTransport(
        (providerId, modelKey) =>
          providerId === 'openai' && modelKey === 'test-model'
            ? {
                samplingParams: { top_p: 0.9, presence_penalty: 0.1 },
                extraBody: { enable_thinking: false },
              }
            : undefined,
      );
      await collectEvents(transport.stream(client, createRequest(withTools)));
      expect(capturedReqs).toHaveLength(1);
      expect(capturedReqs[0]).toMatchObject({
        model: 'test-model',
        top_p: 0.9,
        presence_penalty: 0.1,
        enable_thinking: false,
      });
    }
  });

  it('resolves per-model generationConfig overrides layered over top-level model.generationConfig', () => {
    const root = {
      model: {
        generationConfig: {
          samplingParams: { temperature: 0.5, top_p: 0.9 },
          extra_body: { shared: true },
        },
      },
      modelProviders: {
        openai: [
          {
            id: 'model-a',
            baseUrl: 'http://127.0.0.1:1/v1',
            envKey: 'KEY_A',
            generationConfig: {
              samplingParams: { temperature: 0.2 },
              extra_body: { enable_thinking: false },
            },
          },
          {
            id: 'model-b',
            baseUrl: 'http://127.0.0.1:2/v1',
            envKey: 'KEY_B',
            generationConfig: {
              extra_body: { provider_tag: 'second' },
            },
          },
          {
            id: 'openai/gpt-4o',
            baseUrl: 'http://127.0.0.1:1/v1',
            envKey: 'KEY_A',
            generationConfig: {
              extra_body: { provider_tag: 'openrouter-nested' },
            },
          },
        ],
      },
    };
    expect(
      resolveLegacyGenerationOverrides(
        root,
        undefined,
        'openai',
        'openai/model-a',
      ),
    ).toEqual({
      samplingParams: { temperature: 0.2, top_p: 0.9 },
      extraBody: { shared: true, enable_thinking: false },
    });
    expect(
      resolveLegacyGenerationOverrides(
        root,
        undefined,
        'openai-2',
        'openai-2/model-b',
      ),
    ).toEqual({
      samplingParams: { temperature: 0.5, top_p: 0.9 },
      extraBody: { shared: true, provider_tag: 'second' },
    });
    expect(
      resolveLegacyGenerationOverrides(
        root,
        undefined,
        'openai',
        'openai/openai/gpt-4o',
      ),
    ).toEqual({
      samplingParams: { temperature: 0.5, top_p: 0.9 },
      extraBody: { shared: true, provider_tag: 'openrouter-nested' },
    });
  });
});
