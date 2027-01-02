/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from './config/settings.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { ModSession } from './services/mod-session.js';

export function registerUsageStatisticsNoticeTests(
  getContext: () => {
    mockConfig: Config;
    mockSettings: LoadedSettings;
    mockLlmClient: { sendMessageStream: Mock };
    processStderrSpy: MockInstance;
    processStdoutSpy: MockInstance;
    mockTakeUsageStatisticsNotice: Mock;
    mockRecordUsageStatisticsNoticeShown: Mock;
    setupMetricsMock: () => void;
    createStreamFromEvents: (
      events: ServerLlmStreamEvent[],
    ) => AsyncGenerator<ServerLlmStreamEvent>;
  },
): void {
  describe('usage statistics notice', () => {
    const notice = 'usage statistics notice text';
    const finished: ServerLlmStreamEvent = {
      type: LlmEventType.Finished,
      value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
    };

    beforeEach(() => {
      const { setupMetricsMock, mockLlmClient, createStreamFromEvents } =
        getContext();
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([finished]),
      );
    });

    it('emits nothing when no notice is pending', async () => {
      const {
        mockConfig,
        mockSettings,
        mockTakeUsageStatisticsNotice,
        processStderrSpy,
        mockRecordUsageStatisticsNoticeShown,
      } = getContext();
      await runNonInteractive(mockConfig, mockSettings, 'test', 'notice-none');
      expect(mockTakeUsageStatisticsNotice).toHaveBeenCalled();
      expect(processStderrSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('usage statistics'),
      );
      expect(processStderrSpy).not.toHaveBeenCalledWith('null\n');
      expect(mockRecordUsageStatisticsNoticeShown).not.toHaveBeenCalled();
    });

    it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
      'does not emit or record a suppressed notice in %s mode',
      async (format) => {
        const {
          mockConfig,
          mockSettings,
          processStdoutSpy,
          mockRecordUsageStatisticsNoticeShown,
        } = getContext();
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
        await runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'notice-suppressed',
        );
        const stdout = processStdoutSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        expect(stdout).not.toContain('usage_statistics_notice');
        expect(mockRecordUsageStatisticsNoticeShown).not.toHaveBeenCalled();
      },
    );

    it('emits the notice before the error result when Mod startup fails', async () => {
      const {
        mockConfig,
        mockSettings,
        mockTakeUsageStatisticsNotice,
        processStdoutSpy,
      } = getContext();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      mockTakeUsageStatisticsNotice.mockReturnValueOnce(notice);
      vi.spyOn(ModSession, 'create').mockReturnValue({
        initialize: vi.fn().mockRejectedValue(new Error('mod startup failed')),
        close: vi.fn().mockResolvedValue(undefined),
        flushOutput: vi.fn().mockResolvedValue(undefined),
        flushLogs: vi.fn(),
        syncSession: vi.fn().mockResolvedValue(undefined),
        hasToolHooks: false,
        toolCall: () => undefined,
        takeSubmittedPrompt: () => undefined,
        discardSubmittedPrompts: () => {},
        notePersonPrompt: vi.fn(),
      } as unknown as ModSession);

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'test',
        'notice-mod-fail',
      ).catch(() => undefined);

      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages: Array<{ type?: string; subtype?: string }> =
        JSON.parse(stdout);
      const types = messages.map((m) => `${m.type}/${m.subtype ?? ''}`);
      expect(types[0]).toBe('system/init');
      const noticeIndex = types.indexOf('system/usage_statistics_notice');
      const resultIndex = types.findIndex((t) => t.startsWith('result/'));
      expect(noticeIndex).toBeGreaterThan(0);
      expect(resultIndex).toBeGreaterThan(noticeIndex);
    });

    it('writes the notice to stderr in text mode', async () => {
      const {
        mockConfig,
        mockSettings,
        mockTakeUsageStatisticsNotice,
        processStderrSpy,
        processStdoutSpy,
      } = getContext();
      mockTakeUsageStatisticsNotice.mockReturnValueOnce(notice);
      await runNonInteractive(mockConfig, mockSettings, 'test', 'notice-text');
      expect(processStderrSpy).toHaveBeenCalledWith(`${notice}\n`);
      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stdout).not.toContain(notice);
    });

    it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
      'emits the notice as a system message after init in %s mode',
      async (format) => {
        const {
          mockConfig,
          mockSettings,
          mockTakeUsageStatisticsNotice,
          processStderrSpy,
          processStdoutSpy,
          mockRecordUsageStatisticsNoticeShown,
        } = getContext();
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
        mockTakeUsageStatisticsNotice.mockReturnValueOnce(notice);
        await runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'notice-json',
        );
        expect(processStderrSpy).not.toHaveBeenCalledWith(`${notice}\n`);
        const stdout = processStdoutSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        const messages: Array<{
          type?: string;
          subtype?: string;
          data?: unknown;
        }> =
          format === OutputFormat.JSON
            ? JSON.parse(stdout)
            : stdout
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
        const initIndex = messages.findIndex(
          (m) => m.type === 'system' && m.subtype === 'init',
        );
        const noticeIndex = messages.findIndex(
          (m) => m.type === 'system' && m.subtype === 'usage_statistics_notice',
        );
        expect(initIndex).toBe(0);
        expect(noticeIndex).toBeGreaterThan(initIndex);
        expect(messages[noticeIndex].data).toEqual({ notice });
        expect(mockRecordUsageStatisticsNoticeShown).toHaveBeenCalledTimes(1);
        const noticeWriteIndex = processStdoutSpy.mock.calls.findIndex((call) =>
          String(call[0]).includes('usage_statistics_notice'),
        );
        expect(noticeWriteIndex).toBeGreaterThanOrEqual(0);
        expect(
          processStdoutSpy.mock.invocationCallOrder[noticeWriteIndex],
        ).toBeLessThan(
          mockRecordUsageStatisticsNoticeShown.mock.invocationCallOrder[0],
        );
      },
    );
  });
}
