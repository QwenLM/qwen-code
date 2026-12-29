/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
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
