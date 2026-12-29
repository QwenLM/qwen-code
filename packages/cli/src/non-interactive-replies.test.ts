/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Keep this import first so its mocks are registered before importing core.
import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  mockGetCommands,
  setupMetricsMock,
  useSharedLoopWithModToolHooks,
} from './non-interactive-cli.test-support.js';

import {
  LlmEventType,
  LoopType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core';
import { FinishReason } from '@google/genai';
import type { SendMessageOptions } from '@qwen-code/qwen-code-core/core/client.js';
import type { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { Turn } from '@qwen-code/qwen-code-core/core/turn.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonOutputAdapter } from './nonInteractive/io/JsonOutputAdapter.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { goalCommand } from './ui/commands/goalCommand.js';

describe('replies in text output', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
    setupMetricsMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A run whose answer is followed by a turn for a Monitor event. */
  const answerThenEvent = (...later: ServerLlmStreamEvent[]) => {
    const { mockConfig, mockSettings, mockLlmClient, mockMonitorRegistry } =
      fixture;
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      cb?.('Monitor update', 'Monitor event', {
        monitorId: 'mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'The answer.' },
        ]),
      )
      .mockReturnValueOnce(createStreamFromEvents(later));
    return runNonInteractive(mockConfig, mockSettings, 'Prompt', 'prompt-id');
  };

  it('keeps the answer when a later turn fails', async () => {
    await expect(
      answerThenEvent({
        type: LlmEventType.Error,
        value: { error: { message: 'upstream is down' } },
      }),
    ).rejects.toThrow();

    expect(fixture.processStdoutSpy.mock.calls).toEqual([['The answer.\n']]);
  });

  it('does not print the reply of a later turn that loops', async () => {
    await expect(
      answerThenEvent(
        { type: LlmEventType.Content, value: 'Again.' },
        {
          type: LlmEventType.LoopDetected,
          value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
        },
      ),
    ).resolves.toBe(1);

    expect(fixture.processStdoutSpy.mock.calls).toEqual([['The answer.\n']]);
  });

  it.each([
    {
      name: 'complete',
      finishReason: FinishReason.STOP,
      scheduleFollowUp: false,
      exitCode: 0,
      reply: 'First forecast.\nCitations:\nhttps://example.com/first\n',
    },
    {
      name: 'truncated at the end of the run',
      finishReason: FinishReason.MAX_TOKENS,
      scheduleFollowUp: false,
      exitCode: 1,
      reply:
        '\\u001b[31mFirst forecast.\\u001b[0m\nCitations:\nhttps://example.com/first\n',
    },
    {
      name: 'truncated and followed by a complete turn',
      finishReason: FinishReason.MAX_TOKENS,
      scheduleFollowUp: true,
      exitCode: 0,
      reply: 'Final forecast.\nCitations:\nhttps://example.com/final\n',
    },
  ])(
    'prints the correct text when a Goal tool ends a turn ($name)',
    async ({ finishReason, scheduleFollowUp, exitCode, reply }) => {
      const {
        goalRuntime,
        mockConfig,
        mockSettings,
        mockLlmClient,
        mockCoreExecuteToolCall,
        processStdoutSpy,
        processStderrSpy,
      } = fixture;
      mockGetCommands.mockReturnValue([goalCommand]);
      useSharedLoopWithModToolHooks();
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'proposal recorded' }],
        terminateTurn: true,
      });
      const finishTurn = goalRuntime.finishTurn.bind(goalRuntime);
      const finishTurnSpy = vi.spyOn(goalRuntime, 'finishTurn');
      if (scheduleFollowUp) finishTurnSpy.mockImplementationOnce(finishTurn);
      finishTurnSpy.mockResolvedValue(undefined);

      const goalReply =
        (reason: FinishReason, text: string, citation: string) =>
        (
          _parts: unknown,
          _signal: AbortSignal,
          promptId: string,
          { goalPermit }: SendMessageOptions,
        ) => {
          const turn = new Turn({} as LlmChat, promptId);
          turn.finishReason = reason;
          return createStreamFromEvents(
            [
              { type: LlmEventType.Content, value: text },
              {
                type: LlmEventType.ToolCallRequest,
                value: {
                  callId: 'update-goal-' + reason,
                  name: 'update_goal',
                  args: {},
                  isClientInitiated: false,
                  prompt_id: promptId,
                  goalContext: goalPermit,
                },
              },
              { type: LlmEventType.Citation, value: 'Citations:\n' + citation },
              {
                type: LlmEventType.Finished,
                value: { reason, usageMetadata: undefined },
              },
            ],
            turn,
          );
        };
      const firstText =
        finishReason === FinishReason.MAX_TOKENS
          ? '\x1b[31mFirst forecast.\x1b[0m'
          : 'First forecast.';
      mockLlmClient.sendMessageStream
        .mockImplementationOnce(
          goalReply(finishReason, firstText, 'https://example.com/first'),
        )
        .mockImplementationOnce(
          goalReply(
            FinishReason.STOP,
            'Final forecast.',
            'https://example.com/final',
          ),
        );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          '/goal Report the weather.',
          'goal-with-citations',
        ),
      ).resolves.toBe(exitCode);
      expect(finishTurnSpy).toHaveBeenCalledTimes(scheduleFollowUp ? 2 : 1);
      expect(processStdoutSpy.mock.calls).toEqual([
        ['Goal active: Report the weather.\n'],
        [reply],
      ]);
      expect(
        processStderrSpy.mock.calls.some(
          ([text]) => text === 'Response truncated due to token limits.\n',
        ),
      ).toBe(exitCode === 1);
    },
  );

  it('leaves the reply of a turn before the prompt to its adapter', async () => {
    const { mockConfig, mockSettings, mockLlmClient } = fixture;
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Hello, hook.' },
      ]),
    );
    const adapter = new JsonOutputAdapter(mockConfig);
    const emitResult = vi.spyOn(adapter, 'emitResult').mockReturnValue();

    await expect(
      runNonInteractive(mockConfig, mockSettings, 'Hook', 'prompt-id', {
        adapter,
      }),
    ).resolves.toBe(0);

    expect(emitResult).toHaveBeenCalledOnce();
    expect(fixture.processStdoutSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'reports a run without text, but not a turn before the prompt (whole run: %s)',
    async (wholeRun) => {
      const { mockConfig, mockSettings, mockLlmClient } = fixture;
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'Prompt',
          'prompt-id',
          wholeRun ? {} : { adapter: new JsonOutputAdapter(mockConfig) },
        ),
      ).resolves.toBe(0);

      const notice = ['The model returned no text.\n'];
      if (wholeRun) {
        expect(fixture.processStderrSpy.mock.calls).toContainEqual(notice);
      } else {
        expect(fixture.processStderrSpy.mock.calls).not.toContainEqual(notice);
      }
    },
  );
});
