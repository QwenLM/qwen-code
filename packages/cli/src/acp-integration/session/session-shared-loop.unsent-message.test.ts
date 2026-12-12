/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  mockChat,
  mockClient,
  mockConfig,
  mockLlmClient,
  runAcpToolBatchSpy,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';

describe.each([false, true])('unsent round (kernel=%s)', (kernel) => {
  setupSessionTests();

  beforeEach(() => {
    vi.mocked(runAgentLoop).mockClear();
    mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(kernel);
  });

  const input = 'also check the changelog';
  const readCall = {
    id: 'call-read',
    name: 'read_file',
    args: { file_path: '/tmp/a.txt' },
  };

  function useReadWhileTheUserTypes() {
    const queued: string[] = [];
    runAcpToolBatchSpy.mockImplementationOnce(async () => {
      queued.push(input);
      return {
        parts: [
          {
            functionResponse: {
              id: readCall.id,
              name: readCall.name,
              response: { output: 'done' },
            },
          },
        ],
        results: [],
        stopAfterPermissionCancel: false,
      };
    });
    vi.mocked(mockClient.extMethod).mockImplementation(async (method) =>
      method === 'craft/drainMidTurnQueue'
        ? { messages: queued.splice(0), hasQueuedPrompt: false }
        : {},
    );

    let pushes = 0;
    mockChat.getUserContentPushCount = vi.fn(() => pushes);
    const send = vi.fn().mockImplementation(() => createEmptyStream());
    send.mockImplementationOnce(() =>
      (async function* () {
        pushes++;
        yield {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: readCall.id,
            name: readCall.name,
            args: readCall.args,
            isClientInitiated: false,
            prompt_id: 'test-session-id########1',
          },
          functionCall: readCall,
        };
        yield {
          type: LlmEventType.Finished,
          value: { reason: FinishReason.STOP },
        };
      })(),
    );
    Object.assign(mockLlmClient, {
      admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
      sendMessageStream: send,
    });
    return send;
  }

  const prompt = () =>
    session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });

  function expectKeptResultsAndInput() {
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
      expect(options).toMatchObject({ maxRounds: 1, useEventBus: kernel });
    }
    expect(mockChat.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [
        expect.objectContaining({
          functionResponse: expect.objectContaining({ id: readCall.id }),
        }),
        expect.objectContaining({ text: expect.stringContaining(input) }),
      ],
    });
  }

  it('keeps the input taken with the results when the request fails', async () => {
    const send = useReadWhileTheUserTypes();
    send.mockImplementationOnce(() =>
      // eslint-disable-next-line require-yield
      (async function* () {
        throw new Error('Request timed out before the history push');
      })(),
    );

    await expect(prompt()).rejects.toThrow('Request timed out');

    expect(send).toHaveBeenCalledTimes(2);
    expectKeptResultsAndInput();
  });

  it('keeps the input taken with the results when the session token limit stops it', async () => {
    const send = useReadWhileTheUserTypes();
    send.mockImplementationOnce(() =>
      (async function* () {
        yield {
          type: LlmEventType.SessionTokenLimitExceeded,
          value: { currentTokens: 120, limit: 100, message: 'over' },
        };
      })(),
    );

    await expect(prompt()).resolves.toMatchObject({ stopReason: 'max_tokens' });

    expect(send).toHaveBeenCalledTimes(2);
    expectKeptResultsAndInput();
  });
});
