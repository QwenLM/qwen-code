/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { LoopEventBus } from '../../event-bus/bus.js';
import {
  LlmRequestPreparationError,
  StreamEventType,
} from '../../core/llm-chat.js';
import { modelChunk, streamOf } from '../../test-utils/model-fixtures.js';
import { AgentEventType } from './agent-events.js';
import { ContextState } from './agent-headless.js';
import { createHeadlessWithChat } from './agent-headless.test-helper.js';
import { AgentInteractive } from './agent-interactive.js';
import { AgentStatus, AgentTerminateMode } from './agent-types.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['request', 'chunk'])(
  'ends as CANCELLED when a parent cancels a pending %s',
  async (phase) => {
    const { headless, send, config } = await createHeadlessWithChat();
    const publish = vi.spyOn(LoopEventBus.prototype, 'publish');
    const debug = vi.spyOn(config.getDebugLogger(), 'debug');
    const parent = new AbortController();
    // Trigger cancellation only after the provider is listening for it.
    const pending = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
        parent.abort();
      });
    send.mockImplementationOnce(async (_model, params) => {
      const signal = params.config?.abortSignal;
      if (!signal) throw new Error('Missing round signal');
      if (phase === 'request') return pending(signal);
      return (async function* () {
        yield await pending(signal);
      })();
    });
    const ctx = new ContextState();
    ctx.set('task_prompt', 'Wait for the model');
    await expect(headless.execute(ctx, parent.signal)).resolves.toBeUndefined();
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
    expect(headless.getLastError()).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    const events = publish.mock.calls.map(([event]) => event.type);
    expect(events).not.toContain('handler.failed');
    expect(events).toContain('llm.settled');
    expect(debug).not.toHaveBeenCalledWith(
      expect.stringContaining('rejected during cancellation'),
    );
  },
);

it('records a concurrent failure without logging provider details or failing the cancellation', async () => {
  const { headless, config, send } = await createHeadlessWithChat();
  const debug = vi.spyOn(config.getDebugLogger(), 'debug');
  const parent = new AbortController();
  const failure = new TypeError('private provider detail');
  failure.name = 'provider-controlled name';
  send.mockImplementationOnce(async () => {
    parent.abort();
    throw failure;
  });
  await headless.execute(new ContextState(), parent.signal);
  expect(headless.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
  expect(headless.getLastError()).toBeUndefined();
  expect(debug).toHaveBeenCalledWith(
    expect.stringMatching(
      /^\[AgentCore\] run [\da-f-]{36} round 1 rejected during cancellation \(TypeError\)$/,
    ),
  );
  expect(debug.mock.calls.flat()).not.toContain(failure);
  expect(JSON.stringify(debug.mock.calls)).not.toContain(failure.message);
  expect(JSON.stringify(debug.mock.calls)).not.toContain(failure.name);
});

it.each(['preparation', 'round end'])(
  'preserves a %s failure racing a parent cancel',
  async (phase) => {
    const { headless, send } = await createHeadlessWithChat();
    const parent = new AbortController();
    const failure =
      phase === 'preparation'
        ? new LlmRequestPreparationError('could not persist request')
        : new Error('round end failed');
    const onError = vi.fn();
    headless.getCore().eventEmitter.on(AgentEventType.ERROR, onError);
    if (phase === 'preparation') {
      send.mockImplementationOnce(async () => {
        parent.abort();
        throw failure;
      });
    } else {
      send.mockResolvedValueOnce(
        streamOf({
          type: StreamEventType.CHUNK,
          value: modelChunk([{ text: 'Done' }]),
        }),
      );
      headless.getCore().eventEmitter.on(AgentEventType.ROUND_END, () => {
        parent.abort();
        throw failure;
      });
    }
    await expect(
      headless.execute(new ContextState(), parent.signal),
    ).rejects.toBe(failure);
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    expect(onError).toHaveBeenCalledTimes(1);
  },
);

it.each(['round', 'agent'])(
  'handles injected input when cancelling the %s during a request',
  async (scope) => {
    const { headless, send } = await createHeadlessWithChat();
    const agent = new AgentInteractive(
      { agentId: 'interactive', agentName: 'Interactive' },
      headless.getCore(),
    );
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    send
      .mockImplementationOnce(async (_model, params) => {
        const signal = params.config?.abortSignal;
        if (!signal) throw new Error('Missing round signal');
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
          started();
        });
      })
      .mockResolvedValueOnce(
        streamOf({
          type: StreamEventType.CHUNK,
          value: modelChunk([{ text: 'Acknowledged' }]),
        }),
      );
    await agent.start(new ContextState());
    agent.enqueueMessage('first request');
    await pending;
    expect(
      agent.injectExternalMessage({
        kind: 'notification',
        text: 'shutdown_request',
      }),
    ).toBe(true);
    if (scope === 'agent') agent.abort();
    else agent.cancelCurrentRound();
    await agent.waitForCompletion();
    if (scope === 'agent') {
      expect(agent.getStatus()).toBe(AgentStatus.CANCELLED);
      expect(agent.getLastRoundError()).toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      return;
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].message).toEqual([
      { text: 'shutdown_request' },
    ]);
    expect(
      agent.getMessages().filter((m) => m.content === 'Agent round cancelled.'),
    ).toHaveLength(1);
    expect(agent.getLastRoundError()).toBeUndefined();
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);
  },
);
