/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { StreamEventType } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  mockChat,
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

async function startWaitingPrompt() {
  let releaseWait!: () => void;
  const waitGate = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  const skipDelay = vi.fn(() => releaseWait());
  let waitingResolve!: () => void;
  const waiting = new Promise<void>((resolve) => {
    waitingResolve = resolve;
  });
  const stream = (async function* () {
    yield {
      type: StreamEventType.RETRY,
      retryInfo: {
        attempt: 1,
        maxRetries: 3,
        delayMs: 60_000,
        skipDelay,
      },
    };
    waitingResolve();
    await waitGate;
    yield {
      type: StreamEventType.CHUNK,
      value: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
    };
  })();
  vi.mocked(mockChat.sendMessageStream).mockResolvedValueOnce(stream as never);
  const promptPromise = session.prompt({
    sessionId: 'test-session-id',
    prompt: [{ type: 'text', text: 'hi' }],
  });
  await waiting;
  return { promptPromise, skipDelay, releaseWait };
}

describe('Session retry skip control', () => {
  setupSessionTests();

  it('skips the active backoff wait when setModel switches an unlocked turn', async () => {
    pinLegacyLoop();
    const { promptPromise, skipDelay } = await startWaitingPrompt();
    await session.setModel(
      { sessionId: 'test-session-id', modelId: 'qwen3-coder-plus' },
      { persistDefault: false },
    );
    expect(skipDelay).toHaveBeenCalledOnce();
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: 'end_turn' });
  });

  it('does not wake the retry wait when setModel keeps the same route', async () => {
    pinLegacyLoop();
    const { promptPromise, skipDelay, releaseWait } =
      await startWaitingPrompt();
    await session.setModel(
      { sessionId: 'test-session-id', modelId: 'qwen3-code-plus' },
      { persistDefault: false },
    );
    expect(skipDelay).not.toHaveBeenCalled();
    releaseWait();
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: 'end_turn' });
  });

  it('does not wake a retry wait whose turn is pinned to a model override', async () => {
    pinLegacyLoop();
    const sessionInternals = session as unknown as {
      retryStatusNotifier: {
        beginModelSend: (override: string | undefined) => () => void;
      };
    };
    const release =
      sessionInternals.retryStatusNotifier.beginModelSend('vision-agent\0');
    const { promptPromise, skipDelay, releaseWait } =
      await startWaitingPrompt();
    try {
      await session.setModel(
        { sessionId: 'test-session-id', modelId: 'qwen3-coder-plus' },
        { persistDefault: false },
      );
      expect(skipDelay).not.toHaveBeenCalled();
    } finally {
      release();
    }
    releaseWait();
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: 'end_turn' });
  });
});
