/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
} from './non-interactive-cli.test-support.js';
import type { ServerLlmStreamEvent } from '@qwen-code/qwen-code-core';
import {
  LlmEventType,
  LoopReason,
  LoopType,
  OutputFormat,
} from '@qwen-code/qwen-code-core';
import { FinishReason } from '@google/genai';
import type { CLIMessage } from './nonInteractive/types.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('headless turn tool-call cap wind-down', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const windDownEvents = (): ServerLlmStreamEvent[] => [
    {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'skipped-1',
        name: 'testTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-winddown',
      },
    },
    { type: LlmEventType.Content, value: 'Handoff summary.' },
    {
      type: LlmEventType.Finished,
      value: { reason: FinishReason.STOP, usageMetadata: undefined },
    },
    {
      type: LlmEventType.LoopDetected,
      value: {
        loopType: LoopType.TURN_TOOL_CALL_CAP,
        loopReason: LoopReason.EXPLICIT_CAP,
        toolCallCount: 3,
        toolCallLimit: 2,
        toolCallSummary: 'read_file ×3, 0 writes',
        turnToolCallCapWindDown: true,
      },
    },
  ];

  it.each([OutputFormat.TEXT, OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'treats a successful wind-down as a completed turn in %s mode',
    async (format) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        mockCoreExecuteToolCall,
        processStdoutSpy,
        processStderrSpy,
      } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(windDownEvents()),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'long turn',
        'prompt-winddown',
      );

      expect(exitCode).toBe(0);
      expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();

      const notice =
        'Reached the per-turn tool-call limit (2 tool calls, stopped at 3). The turn is paused after a wind-down summary; send a new instruction to continue.';
      if (format === OutputFormat.TEXT) {
        expect(
          processStderrSpy.mock.calls.some(([text]) =>
            String(text).includes(notice),
          ),
        ).toBe(true);
        expect(
          processStdoutSpy.mock.calls.some(([text]) =>
            String(text).includes('Handoff summary.'),
          ),
        ).toBe(true);
      } else {
        const frames = processStdoutSpy.mock.calls.flatMap(([chunk]) => {
          const parsed = JSON.parse(String(chunk)) as CLIMessage | CLIMessage[];
          return Array.isArray(parsed) ? parsed : [parsed];
        });
        expect(frames).toContainEqual(
          expect.objectContaining({
            type: 'system',
            subtype: 'turn_tool_call_cap_winddown',
            data: expect.objectContaining({ notice }),
          }),
        );
        expect(frames).toContainEqual(
          expect.objectContaining({
            type: 'assistant',
            message: expect.objectContaining({
              content: expect.arrayContaining([
                { type: 'text', text: 'Handoff summary.' },
              ]),
            }),
          }),
        );
        expect(frames).toContainEqual(
          expect.objectContaining({
            type: 'result',
            is_error: false,
            terminal_reason: 'completed',
            result: 'Handoff summary.',
          }),
        );
      }
    },
  );
});
