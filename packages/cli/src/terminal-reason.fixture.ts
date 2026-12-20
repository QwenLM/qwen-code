/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { FinishReason } from '@google/genai';
import { expect, it, vi, type Mock, type MockInstance } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { UnauthorizedError } from '@qwen-code/qwen-code-core/utils/errors.js';
import type { LoadedSettings } from './config/settings.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { AlreadyReportedError } from './utils/errors.js';

export function finishedEvent(reason: FinishReason): ServerLlmStreamEvent {
  return {
    type: LlmEventType.Finished,
    value: { reason, usageMetadata: undefined },
  };
}

export function registerTerminalReasonTests(
  getContext: () => {
    mockConfig: Config;
    mockSettings: LoadedSettings;
    mockLlmClient: { sendMessageStream: Mock };
    processStdoutSpy: MockInstance;
    setupMetricsMock: () => void;
    createStreamFromEvents: (
      events: ServerLlmStreamEvent[],
    ) => AsyncGenerator<ServerLlmStreamEvent>;
    queueMonitorNotification: (monitorId: string) => void;
    expectJsonSuccess: (reason: string) => void;
  },
) {
  it.each([
    [
      'non-continuation Retry',
      { type: LlmEventType.Retry } as ServerLlmStreamEvent,
    ],
    [
      'ModelFallback',
      {
        type: LlmEventType.ModelFallback,
        fromModel: 'model-a',
        toModel: 'model-b',
      } as ServerLlmStreamEvent,
    ],
  ] as const)(
    'keeps the foreground terminal_reason when a drained round discards its text on %s',
    async (_label, discardEvent) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        processStdoutSpy,
        setupMetricsMock,
        createStreamFromEvents,
        queueMonitorNotification,
      } = getContext();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      queueMonitorNotification('mon_discard');
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.Content,
              value: 'truncated foreground answer',
            },
            finishedEvent(FinishReason.MAX_TOKENS),
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'discarded draft' },
            discardEvent,
            finishedEvent(FinishReason.STOP),
          ]),
        );

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'test', 'drain-discard'),
      ).resolves.toBe(0);

      const output = String(processStdoutSpy.mock.calls.at(-1)?.[0]);
      const result = JSON.parse(output).at(-1);
      expect(result).toMatchObject({
        subtype: 'success',
        is_error: false,
        terminal_reason: 'max_tokens',
        result: 'truncated foreground answer',
      });
    },
  );

  it.each([
    [FinishReason.STOP, 'completed'],
    [FinishReason.SAFETY, 'model_refusal'],
    [FinishReason.RECITATION, 'model_refusal'],
    [FinishReason.BLOCKLIST, 'model_refusal'],
    [FinishReason.PROHIBITED_CONTENT, 'model_refusal'],
    [FinishReason.SPII, 'model_refusal'],
    [FinishReason.IMAGE_SAFETY, 'model_refusal'],
    [FinishReason.IMAGE_RECITATION, 'model_refusal'],
    [FinishReason.IMAGE_PROHIBITED_CONTENT, 'model_refusal'],
    [FinishReason.IMAGE_OTHER, 'model_refusal'],
    [FinishReason.MAX_TOKENS, 'max_tokens'],
  ] as const)(
    'reports a %s finish in JSON results',
    async (reason, expected) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        setupMetricsMock,
        createStreamFromEvents,
        expectJsonSuccess,
      } = getContext();
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'partial answer' },
          finishedEvent(reason),
        ]),
      );
      await runNonInteractive(mockConfig, mockSettings, 'Test', 'finish');
      expectJsonSuccess(expected);
    },
  );

  it.each([
    [429, '429 Too Many Requests', 'api_error'],
    [400, 'maximum context length exceeded', 'prompt_too_long'],
  ] as const)(
    'fails stream-json runs when the model stream emits an API error (%s)',
    async (status, message, expected) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        processStdoutSpy,
        setupMetricsMock,
        createStreamFromEvents,
      } = getContext();
      (mockConfig.getOutputFormat as Mock).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          { type: LlmEventType.Error, value: { error: { message, status } } },
        ]),
      );

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'Test input', 'api-error'),
      ).rejects.toBeInstanceOf(AlreadyReportedError);

      const results = processStdoutSpy.mock.calls
        .map((call) => String(call[0]).trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { [key: string]: unknown })
        .filter((message) => message['type'] === 'result');

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: expected,
        error: { message: expect.stringContaining(message) },
      });
    },
  );

  it.each([
    [
      'UnauthorizedError',
      () => new UnauthorizedError('Token expired'),
      'api_error',
    ],
    [
      'HTTP 503 error',
      () =>
        Object.assign(new Error('503 Service Unavailable'), { status: 503 }),
      'api_error',
    ],
    [
      'context length error',
      () => new Error('maximum context length exceeded'),
      'prompt_too_long',
    ],
    ['generic Error', () => new Error('unexpected failure'), 'execution_error'],
  ] as const)(
    'classifies thrown %s in JSON results',
    async (_label, createError, expected) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        processStdoutSpy,
        setupMetricsMock,
      } = getContext();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockImplementation(() => {
        throw createError();
      });

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'Test input', 'thrown-err'),
      ).rejects.toThrow();

      const output = String(processStdoutSpy.mock.calls.at(-1)?.[0]);
      const result = JSON.parse(output).at(-1);
      expect(result).toMatchObject({
        type: 'result',
        is_error: true,
        terminal_reason: expected,
      });
    },
  );
}
