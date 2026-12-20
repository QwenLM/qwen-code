/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MID_TURN_QUEUE_DRAIN_METHOD } from '../../bridgeTypes.js';
import { createDeferred } from '../../channel-sharding.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

async function startTurn() {
  const done = createDeferred<void>();
  const handle = makeChannel({
    promptImpl: async () => {
      await done.promise;
      return { stopReason: 'end_turn' };
    },
  });
  const bridge = makeBridge({ channelFactory: async () => handle.channel });
  const { sessionId, clientId } = await bridge.spawnOrAttach({
    workspaceCwd: WS_A,
  });
  const turn = bridge.sendPrompt(
    sessionId,
    { sessionId, prompt: [{ type: 'text', text: 'work' }] },
    undefined,
    { clientId },
  );
  onTestFinished(async () => {
    done.resolve();
    await turn;
    await bridge.shutdown();
  });
  await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
  const { promptId } = handle.agent.promptCalls[0]!._meta?.[
    'qwen-code/invocation'
  ] as { promptId: string };
  const wait = (id = promptId) =>
    handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
      sessionId,
      promptId: id,
      waitForUserInput: true,
    });
  const drain = () =>
    handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
      sessionId,
      promptId,
    });
  return { bridge, sessionId, clientId, done, wait, drain };
}

describe('asynchronous user questions', () => {
  it('only forwards async question support for an opted-in attached user prompt', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const { sessionId, clientId } = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
    });
    const request = {
      sessionId,
      prompt: [{ type: 'text' as const, text: 'clarify' }],
    };
    const optedIn = {
      ...request,
      _meta: { 'qwen.asyncUserQuestions': true },
    };
    try {
      await bridge.sendPrompt(sessionId, request, undefined, { clientId });
      await bridge.sendPrompt(sessionId, optedIn);
      await bridge.sendPrompt(sessionId, optedIn, undefined, {
        clientId,
        channelPrompt: true,
      });
      await bridge.sendPrompt(sessionId, optedIn, undefined, { clientId });
      expect(
        handle.agent.promptCalls.map(
          (p) => p._meta?.['qwen.asyncUserQuestions'],
        ),
      ).toEqual([undefined, undefined, undefined, true]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('wakes a waiting prompt without consuming or echoing its input twice', async () => {
    const { bridge, sessionId, clientId, done, wait, drain } =
      await startTurn();
    const waiting = wait();
    await new Promise<void>((resolve) => setImmediate(resolve));
    bridge.enqueueMidTurnMessage(
      sessionId,
      'Customers',
      { clientId },
      'answer',
    );
    expect(await waiting).toEqual({ available: true });
    expect(await wait()).toEqual({ available: true });
    expect(bridge.getMidTurnMessages(sessionId).settledMessageIds).toEqual([]);
    expect((await drain())['messages']).toEqual(['Customers']);
    expect(bridge.getMidTurnMessages(sessionId).settledMessageIds).toEqual([
      'answer',
    ]);
    const abandoned = wait();
    await new Promise<void>((resolve) => setImmediate(resolve));
    done.resolve();
    expect(await abandoned).toEqual({ available: false });
  });

  it('times out without draining queue-only steering or serving a stale prompt', async () => {
    const { bridge, sessionId, wait, drain } = await startTurn();
    bridge.enqueueMidTurnMessage(sessionId, 'internal', undefined, 'delegate', {
      queueOnly: true,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await wait('previous')).not.toHaveProperty('available', true);
      const waiting = wait();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await waiting).toEqual({ available: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect((await drain())['messages']).toEqual(['internal']);
  });
});
