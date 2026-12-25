/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SettingsService } from '@qwen-code/resource';
import { ProxyInstance } from '../../client/proxy/proxyInstance.js';
import { HttpTransport } from '../../client/transport/httpTransport.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { CustomProviderManager } from '../custom/customProviderManager.js';
import type { ModelProvider } from '../modelProvider.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import {
  createCustomModelProviders,
  createCustomModelProvidersFromSettingsTexts,
} from './customModelProviderFactory.js';

const protocols = [
  {
    name: 'openai',
    metadata: [
      {
        id: 'a',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '' },
            finish_reason: null,
          },
        ],
      },
    ],
    payload: [
      {
        id: 'a',
        model: 'm',
        choices: [
          { index: 0, delta: { content: 'answer' }, finish_reason: null },
        ],
      },
    ],
    terminal: [
      {
        id: 'a',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ],
  },
  {
    name: 'openai-responses',
    metadata: [{ type: 'response.created', response: { id: 'a', model: 'm' } }],
    payload: [
      { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
    ],
    terminal: [{ type: 'response.completed', response: {} }],
  },
  {
    name: 'anthropic',
    metadata: [{ type: 'message_start', message: { id: 'a', model: 'm' } }],
    payload: [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'answer' },
      },
    ],
    terminal: [
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ],
  },
];
type Protocol = (typeof protocols)[number];
const active: Array<{ provider: ModelProvider; completed: Promise<unknown> }> =
  [];

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const h of active.splice(0)) {
    await h.provider.stop();
    await h.completed;
  }
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shares the current daemon proxy across custom provider checks and inference', async () => {
  const settingsService = new SettingsService();
  const provider = {
    baseUrl: 'https://gateway.invalid/v1',
    apiKey: 'test-only-key',
    model: 'm',
  };
  const userSettings = { gateway: provider };
  const projectSettings = { project: provider };
  vi.spyOn(settingsService, 'getProjectSettingsSources').mockReturnValue({
    project: {
      read: () => JSON.stringify({ providers: projectSettings }),
    },
    local: { read: () => undefined },
  } as never);
  const proxyInstance = new ProxyInstance({ settingsService });
  const originalProxy = 'http://original-proxy.invalid:8080';
  const updatedProxy = 'http://updated-proxy.invalid:8080';
  proxyInstance.set(originalProxy);
  const proxyRoutes: Array<string | undefined> = [];
  const frames = [
    ...protocols[0].metadata,
    ...protocols[0].payload,
    ...protocols[0].terminal,
  ];
  vi.spyOn(HttpTransport.prototype, 'invoke').mockImplementation(
    async (request, response) => {
      proxyRoutes.push(request.proxy);
      response.raw = new Response(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  );
  const transports = new ModelTransportManager([
    new ChatCompletionsTransport(),
  ]);
  const customProviderManager = new CustomProviderManager(
    settingsService,
    proxyInstance,
  );
  const config = makeFakeConfig({
    cwd: process.cwd(),
    modelProviderFactory: () =>
      createCustomModelProvidersFromSettingsTexts(
        [JSON.stringify({ providers: userSettings })],
        transports,
        settingsService,
        'user',
        undefined,
        proxyInstance,
      ),
    modelTransportManager: transports,
    settingsService,
    customProviderManager,
  });
  const manager = config.getModelProviderManager();
  async function infer(modelKey: string) {
    const model = (await manager.getModel(modelKey))!;
    manager.setMainModel(model, false);
    const resolution = await manager.select({ purpose: 'main' });
    const response = await manager.inference({
      resolution,
      prompt: { messages: [{ role: 'user', content: 'hello' }] },
    });
    await response.completed;
  }

  vi.stubEnv('QODER_BYOK_CHECK_ENABLED', '1');
  vi.stubEnv('NO_PROXY', '');
  vi.stubEnv('no_proxy', '');
  try {
    await manager.start();
    await customProviderManager.check({
      ...provider,
      providerId: 'gateway',
    });
    await infer('gateway/m');
    await infer('project/m');
    expect(proxyRoutes).toEqual([originalProxy, originalProxy, originalProxy]);

    proxyInstance.set(updatedProxy);
    await infer('gateway/m');
    expect(proxyRoutes.at(-1)).toBe(updatedProxy);

    await manager.replaceCustomProviders(userSettings, projectSettings);
    await infer('gateway/m');
    await infer('project/m');
    expect(proxyRoutes.slice(-2)).toEqual([updatedProxy, updatedProxy]);

    vi.stubEnv('NO_PROXY', 'gateway.invalid');
    await infer('gateway/m');
    expect(proxyRoutes.at(-1)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await config.dispose();
  }
});

/** Exercise settings → factory → Provider → real protocol/client/pipeline; replace only HTTP. */
async function setup(
  protocol: Protocol,
  options: {
    firstPayloadTimeoutMs?: number;
    type?: string;
    stalledHeaders?: boolean;
    skipMetadata?: boolean;
  } = {},
) {
  const sends: Array<{
    signal: AbortSignal;
    body: ReadableStreamDefaultController<Uint8Array>;
    cancel: ReturnType<typeof vi.fn>;
  }> = [];
  const write = (frames: unknown[]) =>
    sends
      .at(-1)!
      .body.enqueue(
        new TextEncoder().encode(
          frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
        ),
      );
  vi.spyOn(HttpTransport.prototype, 'invoke').mockImplementation(
    async (request, response) => {
      const cancel = vi.fn();
      const raw = new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            sends.push({ signal: request.signal!, body, cancel });
          },
          cancel,
        }),
      );
      if (options.stalledHeaders) {
        await new Promise<never>((_resolve, reject) =>
          request.signal!.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          ),
        );
      }
      response.raw = raw;
      if (!options.skipMetadata) write(protocol.metadata);
    },
  );
  const provider = createCustomModelProviders(
    {
      gateway: {
        baseUrl: 'https://gateway.invalid/v1',
        apiKey: 'test-only-key',
        protocol: protocol.name,
        models: [{ model: 'm' }],
        ...(options.type ? { type: options.type } : {}),
        ...(options.firstPayloadTimeoutMs === undefined
          ? {}
          : { firstPayloadTimeoutMs: options.firstPayloadTimeoutMs }),
      },
    },
    new ModelTransportManager([
      new ChatCompletionsTransport(),
      new ResponsesTransport(),
      new MessagesTransport(),
    ]),
    new SettingsService(),
    'user',
  )[0]!;
  const model = (await provider.getModel('gateway/m'))!;
  const caller = new AbortController();
  const response = await provider.inference({
    resolution: { model, config: {} },
    prompt: { messages: [{ role: 'user', content: 'hello' }] },
    control: { signal: caller.signal },
  });
  const completed = response.completed.catch((error) => error);
  active.push({ provider, completed });
  await vi.advanceTimersByTimeAsync(0);
  const finish = () => {
    write(protocol.terminal);
    sends.at(-1)!.body.close();
  };
  return { response, completed, caller, sends, write, finish };
}

const thinking = (value: string, signature = '') => ({
  type: 'content_block_start',
  index: 0,
  content_block: { type: 'thinking', thinking: value, signature },
});
const restart = { type: 'message_start', message: { id: 'b', model: 'm' } };
const closeThinking = { type: 'content_block_stop', index: 0 };

describe('Messages in-stream replacements', () => {
  it('keeps empty thinking and ping outside the effective payload budget', async () => {
    const h = await setup(protocols[2], { firstPayloadTimeoutMs: 50 });
    h.write([thinking(''), { type: 'ping' }, restart]);
    await vi.advanceTimersByTimeAsync(50);
    expect(h.sends[0].signal.aborted).toBe(true);
    h.caller.abort();
  });

  it('fails closed after a tool without replaying or dispatching it twice', async () => {
    const h = await setup(protocols[2]);
    h.write([
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      },
      closeThinking,
      restart,
    ]);
    h.sends[0].body.close();
    await vi.runAllTimersAsync();
    expect(await h.completed).toMatchObject({ kind: 'protocol' });
    expect(h.sends).toHaveLength(1);
    let completedBlocks = 0;
    await expect(
      (async () => {
        for await (const event of h.response.events) {
          if (event.type === 'content_block_complete') completedBlocks++;
        }
      })(),
    ).rejects.toThrow();
    expect(completedBlocks).toBe(1);
  });

  it('streams thinking before text and keeps the original timer cleared across a restart', async () => {
    const h = await setup(protocols[2], { firstPayloadTimeoutMs: 50 });
    const events = h.response.events[Symbol.asyncIterator]();
    h.write([
      thinking(''),
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'OLD' },
      },
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sends[0].signal.aborted).toBe(false);
    await events.next();
    await events.next();
    expect((await events.next()).value).toMatchObject({
      delta: { thinking: 'OLD' },
    });
    h.write([restart]);
    await vi.advanceTimersByTimeAsync(100);
    h.write(protocols[2].payload);
    h.finish();
    expect((await h.response.completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
    expect(h.sends).toHaveLength(1);
  });

  it('does not publish a superseded start or empty thinking block', async () => {
    const h = await setup(protocols[2]);
    h.write([thinking(''), closeThinking, restart, ...protocols[2].payload]);
    h.finish();
    const events = [];
    for await (const event of h.response.events) events.push(event);
    expect(events[0]).toMatchObject({
      type: 'message_start',
      message: { id: 'b' },
    });
    expect(events.filter((e) => e.type === 'message_start')).toHaveLength(1);
  });

  it('cancels with only the replacement partial even without an event reader', async () => {
    const h = await setup(protocols[2]);
    h.write([thinking('OLD', 'SIG_A'), closeThinking, restart]);
    await vi.advanceTimersByTimeAsync(0);
    const error = new DOMException('cancel', 'AbortError');
    h.caller.abort(error);
    expect(await h.completed).toBe(error);
    expect(await h.response.partial).toMatchObject({
      messageId: 'b',
      blocks: [],
      openBlocks: new Map(),
    });
    expect(h.sends).toHaveLength(1);
  });

  it('counts reasoning before a restart against the existing replay budget', async () => {
    const h = await setup(protocols[2]);
    for (let i = 1; i <= 3; i++) {
      expect(h.sends).toHaveLength(i);
      h.write([thinking('OLD'), restart]);
      h.sends.at(-1)!.body.close();
      // Advance past backoff, not the next attempt's first payload timeout.
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(h.sends).toHaveLength(3);
    await expect(h.response.completed).rejects.toThrow();
    expect((await h.response.partial).messageId).toBe('b');
  });
});

describe('Custom Provider first effective payload budget', () => {
  it.each([
    { firstPayloadTimeoutMs: 120_000, type: undefined, budget: 120_000 },
    { firstPayloadTimeoutMs: undefined, type: 'alibaba', budget: 180_000 },
    { firstPayloadTimeoutMs: undefined, type: undefined, budget: 180_000 },
  ])(
    'honors parsed Provider budget $budget',
    async ({ firstPayloadTimeoutMs, type, budget }) => {
      const h = await setup(protocols[0], {
        firstPayloadTimeoutMs,
        type,
        skipMetadata: true,
      });
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0].signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sends[0].signal.aborted).toBe(true);
    },
  );

  it.each(protocols)(
    'does not reset the budget for $name metadata or keepalives',
    async (protocol) => {
      const h = await setup(protocol, { firstPayloadTimeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(40_000);
      // Messages requires a distinct id on a repeated start.
      h.write(protocol.name === 'anthropic' ? [restart] : protocol.metadata);
      h.sends[0].body.enqueue(new TextEncoder().encode(':keepalive\n\n'));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.sends[0].signal.aborted).toBe(true);
      expect(h.sends[0].cancel).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      const error = await h.completed;
      expect(error).toMatchObject({
        kind: 'network',
        code: 'network_failure',
        phase: 'before_output',
      });
      expect(h.sends).toHaveLength(5);
      const streamed = (async () => {
        try {
          for await (const _event of h.response.events) {
            // Drain buffered events before observing the terminal failure.
          }
        } catch (failure) {
          return failure;
        }
        return undefined;
      })();
      expect(await streamed).toBe(error);
    },
  );

  it.each(protocols)(
    'allows $name generation beyond the startup budget after output',
    async (protocol) => {
      const h = await setup(protocol, { firstPayloadTimeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(40);
      h.write(protocol.payload);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0].signal.aborted).toBe(false);
      h.finish();
      expect((await h.response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
    },
  );

  it.each([
    { reasoning_content: 'thinking' },
    {
      tool_calls: [
        {
          index: 0,
          id: 'tool',
          type: 'function',
          function: { name: 'read', arguments: '{}' },
        },
      ],
    },
  ])('accepts reasoning and tool payloads', async (delta) => {
    const h = await setup(protocols[0], { firstPayloadTimeoutMs: 50 });
    h.write([
      {
        id: 'a',
        model: 'm',
        choices: [{ index: 0, delta, finish_reason: null }],
      },
    ]);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(h.sends[0].signal.aborted).toBe(false);
    h.write(protocols[0].payload);
    h.finish();
    expect((await h.response.completed).blocks).toContainEqual({
      type: 'text',
      text: 'answer',
    });
  });

  it('bounds response-header waits and preserves timeout classification through AbortError', async () => {
    const h = await setup(protocols[0], {
      firstPayloadTimeoutMs: 50,
      stalledHeaders: true,
    });
    await vi.runAllTimersAsync();
    expect(await h.completed).toMatchObject({
      kind: 'network',
      code: 'network_failure',
    });
    expect(h.sends).toHaveLength(5);
  });

  it('keeps caller cancellation ahead of the timeout and prevents retries', async () => {
    const h = await setup(protocols[0], { firstPayloadTimeoutMs: 50 });
    const error = new DOMException('User cancelled', 'AbortError');
    h.caller.abort(error);
    expect(await h.completed).toBe(error);
    await vi.runAllTimersAsync();
    expect(h.sends).toHaveLength(1);
  });

  it.each([false, true])(
    'cancels real HTTP before effective output (headers=%s)',
    async (headers) => {
      vi.useRealTimers();
      let disconnect!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        disconnect = resolve;
      });
      let requests = 0;
      const server = createServer((req, res) => {
        requests++;
        req.resume();
        req.on('end', () => {
          res.once('close', disconnect);
          if (headers) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify(protocols[0].metadata[0])}\n\n`);
          }
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const provider = createCustomModelProviders(
        {
          gateway: {
            baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            apiKey: 'test-only',
            protocol: 'openai',
            models: [{ model: 'm' }],
            firstPayloadTimeoutMs: 200,
          },
        },
        new ModelTransportManager([new ChatCompletionsTransport()]),
        new SettingsService(),
        'user',
      )[0]!;
      try {
        const model = (await provider.getModel('gateway/m'))!;
        const response = await provider.inference({
          resolution: { model, config: {} },
          prompt: { messages: [] },
        });
        active.push({
          provider,
          completed: response.completed.catch((error) => error),
        });
        await disconnected;
        expect(requests).toBe(1);
      } finally {
        await provider.stop();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    5000,
  );
});
