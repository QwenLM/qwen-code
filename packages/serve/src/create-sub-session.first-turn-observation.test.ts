/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('first-turn sub-session observation', () => {
  const WS = '/tmp/ws';

  it.each(['timeout', 'incomplete'] as const)(
    'marks a %s first-turn observation as lost contact while the prompt stays pending',
    async (stopReason) => {
      const fake = makeFakeBridge({
        blockAfterEvents: stopReason === 'timeout',
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
        firstTurnTimeoutMs: 10,
        sentModeDrainTimeoutMs: 20,
      });

      const result = await launcher.launch({
        prompt: 'keep working',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      });
      expect(result.stopReason).toBe(stopReason);
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
          status: 'failed',
          lostContact: true,
        }),
      );
      launcher.stop();
    },
  );

  it.each([
    { stopReason: 'end_turn', status: 'completed' },
    { stopReason: 'shutdown', status: 'cancelled' },
  ] as const)(
    'leaves normal first-turn $stopReason settlement unmarked as lost contact',
    async ({ stopReason, status }) => {
      const fake = makeFakeBridge({
        events: (promptId) => [turnComplete(promptId, stopReason)],
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
        firstTurnTimeoutMs: 100,
        sentModeDrainTimeoutMs: 100,
      });

      await launcher.launch({
        prompt: 'finish normally',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      });
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({ status }),
      );
      expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
        'lostContact',
      );
      launcher.stop();
    },
  );

  it('marks a first-turn observation subscription failure as lost contact', async () => {
    const fake = makeFakeBridge({ blockAfterEvents: true });
    const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    let subscriptions = 0;
    fake.bridge.subscribeEvents = async function* (sessionId, options) {
      subscriptions += 1;
      if (subscriptions === 2) {
        throw new Error('SubscriberLimitExceededError');
      }
      yield* subscribe(sessionId, options);
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 10,
      sentModeDrainTimeoutMs: 500,
    });

    const result = await launcher.launch({
      prompt: 'observation fails',
      completion: 'first-turn',
      callerSessionId: 'parent-1',
    });
    expect(result.stopReason).toBe('timeout');
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
        lostContact: true,
      }),
    );
    launcher.stop();
  });

  it.each([
    {
      name: 'completed',
      events: (promptId: string) => [
        chunk('foreground confirmed'),
        turnComplete(promptId, 'end_turn'),
      ],
      stopReason: 'end_turn',
      status: 'completed',
    },
    {
      name: 'failed',
      events: (promptId: string) => [turnError(promptId, 'turn failed')],
      stopReason: 'error',
      status: 'failed',
    },
  ] as const)(
    'keeps a confirmed foreground $name outcome when the record subscription fails',
    async ({ events, stopReason, status }) => {
      const fake = makeFakeBridge({ events });
      const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
      let subscriptions = 0;
      fake.bridge.subscribeEvents = async function* (sessionId, options) {
        subscriptions += 1;
        if (subscriptions === 2) {
          throw new Error('SubscriberLimitExceededError');
        }
        yield* subscribe(sessionId, options);
      };
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
        firstTurnTimeoutMs: 100,
        sentModeDrainTimeoutMs: 100,
      });

      const result = await launcher.launch({
        prompt: 'foreground confirms outcome',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      });
      expect(result.stopReason).toBe(stopReason);
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({ status }),
      );
      expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
        'lostContact',
      );
      if (status === 'completed') {
        await expect(
          launcher.queryOutgoing(
            {
              callerSessionId: 'parent-1',
              taskIds: [result.sessionId],
              timeoutMs: 0,
            },
            new AbortController().signal,
          ),
        ).resolves.toMatchObject({
          tasks: [
            {
              taskId: result.sessionId,
              status: 'completed',
              result: 'foreground confirmed',
            },
          ],
        });
      }
      launcher.stop();
    },
  );

  it('keeps a delayed foreground outcome when the record stream ends early', async () => {
    const fake = makeFakeBridge({
      events: (promptId) => [
        chunk('foreground confirmed'),
        turnComplete(promptId, 'end_turn'),
      ],
    });
    const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    let subscriptions = 0;
    fake.bridge.subscribeEvents = async function* (sessionId, options) {
      subscriptions += 1;
      if (subscriptions === 2) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield* subscribe(sessionId, options);
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 200,
      sentModeDrainTimeoutMs: 200,
    });

    const result = await launcher.launch({
      prompt: 'foreground finishes after the record stream',
      completion: 'first-turn',
      callerSessionId: 'parent-1',
    });
    expect(result.stopReason).toBe('end_turn');
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'completed',
      }),
    );
    expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
      'lostContact',
    );
    launcher.stop();
  });

  it.each([
    { name: 'returns', mode: 'return' },
    { name: 'throws', mode: 'throw' },
  ] as const)(
    'keeps a confirmed foreground outcome when the record stream $name on stop',
    async ({ mode }) => {
      const fake = makeFakeBridge({
        events: (promptId) => [
          chunk('foreground confirmed'),
          turnComplete(promptId, 'end_turn'),
        ],
      });
      const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
      let subscriptions = 0;
      fake.bridge.subscribeEvents = async function* (sessionId, options) {
        subscriptions += 1;
        if (subscriptions === 2) {
          await new Promise<void>((resolve) => {
            const signal = options?.signal;
            if (!signal || signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          if (mode === 'throw') throw new Error('stream closed');
          return;
        }
        yield* subscribe(sessionId, options);
      };
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
        firstTurnTimeoutMs: 200,
        sentModeDrainTimeoutMs: 200,
      });

      const result = await launcher.launch({
        prompt: 'foreground confirms before stop',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      });
      expect(result.stopReason).toBe('end_turn');
      launcher.stop();
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
          status: 'completed',
        }),
      );
      expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
        'lostContact',
      );
    },
  );

  it('keeps a dispatch failure plain when the record subscription also fails', async () => {
    const fake = makeFakeBridge({
      sendPromptRejects: 'API 429 rate limit',
      blockAfterEvents: true,
    });
    const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    let subscriptions = 0;
    fake.bridge.subscribeEvents = async function* (sessionId, options) {
      subscriptions += 1;
      if (subscriptions === 2) {
        throw new Error('SubscriberLimitExceededError');
      }
      yield* subscribe(sessionId, options);
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
      sentModeDrainTimeoutMs: 500,
    });

    await expect(
      launcher.launch({
        prompt: 'dispatch and observation fail',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      }),
    ).rejects.toThrow(/dispatch failed.*API 429/i);
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
      }),
    );
    expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
      'lostContact',
    );
    launcher.stop();
  });

  it('marks a first-turn record lost contact when both observations fail', async () => {
    const fake = makeFakeBridge({ blockAfterEvents: true });
    const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    fake.bridge.subscribeEvents = async function* (sessionId, options) {
      if (sessionId) throw new Error('SubscriberLimitExceededError');
      yield* subscribe(sessionId, options);
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
      sentModeDrainTimeoutMs: 100,
    });

    await expect(
      launcher.launch({
        prompt: 'both observations fail',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      }),
    ).rejects.toThrow(/SubscriberLimitExceededError/);
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
        lostContact: true,
      }),
    );
    launcher.stop();
  });

  it('keeps dispatch failure plain when foreground and record subscriptions both fail', async () => {
    const fake = makeFakeBridge({
      sendPromptRejects: 'API 429 rate limit',
      blockAfterEvents: true,
    });
    const subscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    fake.bridge.subscribeEvents = async function* (sessionId, options) {
      if (sessionId) throw new Error('SubscriberLimitExceededError');
      yield* subscribe(sessionId, options);
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
      sentModeDrainTimeoutMs: 100,
    });

    await expect(
      launcher.launch({
        prompt: 'dispatch and both observations fail',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      }),
    ).rejects.toThrow();
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
      }),
    );
    expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
      'lostContact',
    );
    launcher.stop();
  });

  it('keeps a first-turn dispatch failure as plain failed without lost contact', async () => {
    const fake = makeFakeBridge({
      sendPromptRejects: 'API 429 rate limit',
      blockAfterEvents: true,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
      sentModeDrainTimeoutMs: 100,
    });

    await expect(
      launcher.launch({
        prompt: 'dispatch fails',
        completion: 'first-turn',
        callerSessionId: 'parent-1',
      }),
    ).rejects.toThrow(/dispatch failed.*API 429/i);
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
      }),
    );
    expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
      'lostContact',
    );
    launcher.stop();
  });

  it('keeps a genuine first-turn failure as a plain failed terminal state', async () => {
    const fake = makeFakeBridge({
      events: (promptId) => [turnError(promptId, 'turn failed')],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
      sentModeDrainTimeoutMs: 100,
    });

    const result = await launcher.launch({
      prompt: 'fail normally',
      completion: 'first-turn',
      callerSessionId: 'parent-1',
    });
    expect(result.stopReason).toBe('error');
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
      }),
    );
    expect(launcher.listOutgoing('parent-1')[0]).not.toHaveProperty(
      'lostContact',
    );
    launcher.stop();
  });
});
