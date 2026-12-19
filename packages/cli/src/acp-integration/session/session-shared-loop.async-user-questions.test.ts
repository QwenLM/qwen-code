/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  mockClient,
  mockConfig,
  mockGoalRuntime,
  mockLlmClient,
  runAcpToolBatchSpy,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_PROMPT_META_KEY } from '@qwen-code/channel-base';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';

const context = {
  version: 1 as const,
  sessionId: 'test-session-id',
  promptId: 'owner',
};
const request = {
  sessionId: context.sessionId,
  prompt: [{ type: 'text' as const, text: 'Draft a note' }],
  _meta: { 'qwen.asyncUserQuestions': true },
};

describe.each([false, true])('async questions (kernel=%s)', (kernel) => {
  setupSessionTests();
  const setWaiter = vi.fn<Config['setAsyncUserQuestionWaiter']>();
  const send = vi.fn();

  beforeEach(() => {
    setWaiter.mockReset().mockReturnValue(true);
    send.mockReset().mockImplementation(createEmptyStream);
    mockConfig.isUnifiedAgentLoopEnabled = vi.fn(() => true);
    mockConfig.isEventBusAgentLoopEnabled = vi.fn(() => kernel);
    mockConfig.getAsyncUserQuestionHostSupported = vi.fn(() => true);
    mockConfig.setAsyncUserQuestionWaiter = setWaiter;
    Object.assign(mockLlmClient, {
      admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
      sendMessageStream: send,
    });
  });

  it.each(['channel', 'goal', 'unsupported host', 'no prompt ID', 'no opt-in'])(
    'keeps async questions unavailable for %s',
    async (reason) => {
      if (reason === 'unsupported host') {
        mockConfig.getAsyncUserQuestionHostSupported = vi.fn(() => false);
      }
      if (reason === 'goal') {
        const permit = { goalId: 'goal-1', revision: 1, turnId: 'turn' };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'idle',
          goal: { ...permit, status: 'active', objective: 'draft' },
        });
        mockGoalRuntime.beginTurn.mockReturnValue(permit);
        mockGoalRuntime.permitForTurn.mockReturnValue(permit);
      }
      await session.prompt(
        {
          ...request,
          _meta: {
            'qwen.asyncUserQuestions': reason !== 'no opt-in',
            ...(reason === 'channel'
              ? { [CHANNEL_PROMPT_META_KEY]: true }
              : {}),
          },
        },
        reason === 'no prompt ID' ? undefined : context,
      );
      expect(send).toHaveBeenCalled();
      expect(setWaiter).not.toHaveBeenCalled();
    },
  );

  it.each(['reply', 'timeout'])(
    'waits on the owning prompt and resumes the next model step on %s',
    async (outcome) => {
      const answer =
        '<ask_user_reply>{"toolUseId":"question","answers":[{"questionIndex":0,"answer":"Customers"}]}</ask_user_reply>';
      const messages: string[] = [];
      vi.mocked(mockClient.extMethod).mockImplementation(
        async (method, params) => {
          if (method !== 'craft/drainMidTurnQueue') return {};
          if (params['waitForUserInput']) {
            if (outcome === 'timeout') return new Promise<never>(() => {});
            messages.push(answer);
            return { available: true };
          }
          return { messages: messages.splice(0), hasQueuedPrompt: false };
        },
      );
      const call = { id: 'wait', name: 'wait_for_user_input', args: {} };
      send.mockImplementationOnce(async function* () {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: call.id,
            name: call.name,
            args: call.args,
            isClientInitiated: false,
            prompt_id: 'test-session-id########1',
          },
          functionCall: call,
        };
        yield {
          type: LlmEventType.Finished,
          value: { reason: FinishReason.STOP },
        };
      });
      runAcpToolBatchSpy.mockImplementationOnce(async () => {
        const waiter = setWaiter.mock.calls.at(-1)?.[0];
        const deadline = new AbortController();
        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValueOnce(deadline.signal);
        try {
          const waiting = waiter?.(new AbortController().signal);
          if (outcome === 'timeout') {
            deadline.abort(new DOMException('Timed out', 'TimeoutError'));
          }
          const ready = await waiting;
          expect(timeout).toHaveBeenCalledWith(30_000);
          return {
            parts: [
              {
                functionResponse: {
                  id: call.id,
                  name: call.name,
                  response: { ready },
                },
              },
            ],
            results: [],
            stopAfterPermissionCancel: false,
          };
        } finally {
          timeout.mockRestore();
        }
      });
      await session.prompt(request, context);
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        'craft/drainMidTurnQueue',
        {
          sessionId: context.sessionId,
          promptId: context.promptId,
          waitForUserInput: true,
        },
      );
      expect(send).toHaveBeenCalledTimes(2);
      const next = send.mock.calls[1][0];
      expect(next).toContainEqual({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: { ready: outcome === 'reply' },
        },
      });
      if (outcome === 'reply') {
        expect(next).toContainEqual({ text: expect.stringContaining(answer) });
      } else {
        expect(JSON.stringify(next)).not.toContain('ask_user_reply');
      }
      expect(setWaiter).toHaveBeenLastCalledWith(undefined);
      expect(mockLlmClient.setTools).not.toHaveBeenCalled();
    },
  );
});
