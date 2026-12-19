/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentBlock } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { StreamEventType } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  mockChat,
  mockConfig,
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

async function startWaitingPrompt(
  prompt: ContentBlock[] = [{ type: 'text', text: 'hi' }],
) {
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
    prompt,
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
    mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
    mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
      id: 'vision-agent',
      baseUrl: 'https://vision.example.com/v1',
      agentCapable: true,
    });
    mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue({
        contentGenerator: {},
        contentGeneratorConfig: {
          model: 'vision-agent',
          modalities: { image: true },
        },
        model: 'vision-agent',
      }),
    });
    const { promptPromise, skipDelay, releaseWait } = await startWaitingPrompt([
      { type: 'text', text: 'look at this' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ]);
    expect(vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[0]).toBe(
      'vision-agent\0https://vision.example.com/v1\0',
    );
    await session.setModel(
      { sessionId: 'test-session-id', modelId: 'qwen3-coder-plus' },
      { persistDefault: false },
    );
    expect(skipDelay).not.toHaveBeenCalled();
    releaseWait();
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: 'end_turn' });

    // The lock ends with its turn.
    const next = await startWaitingPrompt();
    await session.setModel(
      { sessionId: 'test-session-id', modelId: 'qwen3-code-plus' },
      { persistDefault: false },
    );
    expect(next.skipDelay).toHaveBeenCalledOnce();
    expect(await next.promptPromise).toEqual({ stopReason: 'end_turn' });
  });
});
