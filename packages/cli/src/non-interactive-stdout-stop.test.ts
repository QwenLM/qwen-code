/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('stdout after a stop during one-shot terminal reporting', () => {
  let exitListeners: Set<(code: number) => void>;
  beforeEach(() => {
    exitListeners = new Set(process.listeners('exit'));
  });
  afterEach(() => {
    Reflect.deleteProperty(process.stdout, 'writableLength');
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const listener of process.listeners('exit')) {
      if (!exitListeners.has(listener))
        process.removeListener('exit', listener);
    }
  });

  it.each([
    ['SIGINT', 'provider error', 'prompt'],
    ['SIGTERM', 'provider error', 'prompt'],
    ['budget', 'provider error', 'prompt'],
    ['SIGINT', 'already reported', 'prompt'],
    ['SIGTERM', 'already reported', 'prompt'],
    ['budget', 'already reported', 'prompt'],
    ['budget', 'provider error', 'SessionStart'],
    ['SIGTERM', 'already reported', 'SessionStart'],
  ] as const)(
    'bounds stdout and preserves the exit code after %s (%s in %s)',
    async (stop, kind, entry) => {
      vi.resetModules();
      // This fixture registers mocks before the CLI modules are imported.
      const { createNonInteractiveCliTestFixture, setupMetricsMock } =
        await import('./non-interactive-cli.test-support.js');
      const { runNonInteractive } = await import('./nonInteractiveCli.js');
      const { runWithSessionStartMessage } = await import(
        './nonInteractive/session-start-message.js'
      );
      const { registerCleanup } = await import('./utils/cleanup.js');
      const { AlreadyReportedError } = await import('./utils/errors.js');
      const { OutputFormat } = await import(
        '@qwen-code/qwen-code-core/output/types.js'
      );
      const { mockConfig, mockSettings, mockLlmClient, processStdoutSpy } =
        await createNonInteractiveCliTestFixture();
      setupMetricsMock();
      vi.useFakeTimers();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      if (stop === 'budget') {
        vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(1);
      }
      mockLlmClient.sendMessageStream.mockImplementationOnce(() => {
        throw kind === 'already reported'
          ? new AlreadyReportedError('Provider unavailable', 7)
          : new Error('Provider unavailable');
      });
      let startCleanup!: () => void;
      let finishCleanup!: () => void;
      const cleanupStarted = new Promise<void>((resolve) => {
        startCleanup = resolve;
      });
      const cleanupFinished = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      registerCleanup(() => {
        startCleanup();
        return cleanupFinished;
      });
      Object.defineProperty(process.stdout, 'writableLength', {
        configurable: true,
        value: 1,
      });
      const once = process.once.bind(process);
      vi.spyOn(process, 'once').mockImplementation((event, listener) =>
        event === 'SIGINT' || event === 'SIGTERM'
          ? process
          : once(event, listener),
      );
      let finishWrite: (() => void) | undefined;
      processStdoutSpy.mockImplementation((chunk, done) => {
        if (chunk === '') finishWrite = done;
        return true;
      });
      const before =
        stop === 'budget' ? undefined : new Set(process.listeners(stop));
      const prompt = 'Fail with pending output';
      const run = (
        entry === 'SessionStart'
          ? runWithSessionStartMessage(
              runNonInteractive,
              mockConfig,
              mockSettings,
              'SessionStart message',
              prompt,
              'session########0',
            )
          : runNonInteractive(
              mockConfig,
              mockSettings,
              prompt,
              'session########0',
            )
      ).catch((error: unknown) => error);
      try {
        await cleanupStarted;
        if (stop === 'budget') {
          await vi.advanceTimersByTimeAsync(1_000);
        } else {
          const shutdown = process
            .listeners(stop)
            .find((listener) => !before?.has(listener));
          expect(shutdown).toBeDefined();
          shutdown?.(stop);
        }
        finishCleanup();
        await vi.advanceTimersByTimeAsync(0);
        expect(finishWrite).toBeDefined();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(process.exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const code = kind === 'already reported' ? 7 : 1;
        expect(process.exit).toHaveBeenCalledExactlyOnceWith(code);
        await expect(run).resolves.toMatchObject({
          message: `process.exit(${code}) called`,
        });
      } finally {
        finishCleanup();
        finishWrite?.();
        await run;
      }
    },
  );

  it.each(['json', 'text', 'stream-json'] as const)(
    'bounds stdout when a %s run returns its result after the budget expires',
    async (format) => {
      vi.resetModules();
      const {
        createNonInteractiveCliTestFixture,
        createStreamFromEvents,
        setupMetricsMock,
      } = await import('./non-interactive-cli.test-support.js');
      const { runNonInteractive } = await import('./nonInteractiveCli.js');
      const { flushStdout } = await import('./utils/flush-stdout.js');
      const { LlmEventType } = await import(
        '@qwen-code/qwen-code-core/core/turn.js'
      );
      const { OutputFormat } = await import(
        '@qwen-code/qwen-code-core/output/types.js'
      );
      const { mockConfig, mockSettings, mockLlmClient, processStdoutSpy } =
        await createNonInteractiveCliTestFixture();
      setupMetricsMock();
      vi.useFakeTimers();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        {
          json: OutputFormat.JSON,
          text: OutputFormat.TEXT,
          'stream-json': OutputFormat.STREAM_JSON,
        }[format],
      );
      vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(1);
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Final answer' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );
      let releaseRecording!: () => void;
      const recording = new Promise<void>((resolve) => {
        releaseRecording = resolve;
      });
      const recorder = mockConfig.getChatRecordingService()!;
      vi.mocked(recorder.flush).mockReturnValueOnce(recording);

      const abortController = new AbortController();
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'Prompt',
        'test',
        {
          abortController,
        },
      );
      await vi.waitFor(() => expect(recorder.flush).toHaveBeenCalledOnce(), {
        interval: 1,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(abortController.signal.aborted).toBe(true);
      releaseRecording();
      await expect(run).resolves.toBe(0);

      Object.defineProperty(process.stdout, 'writableLength', {
        configurable: true,
        value: 1,
      });
      vi.spyOn(process, 'once').mockReturnValue(process);
      let finishWrite: (() => void) | undefined;
      processStdoutSpy.mockImplementation((chunk, done) => {
        if (chunk === '') finishWrite = done;
        return true;
      });
      const finished = vi.fn();
      const flushing = flushStdout().then(finished);
      try {
        await vi.advanceTimersByTimeAsync(4_999);
        expect(finished).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(finished).toHaveBeenCalledOnce();
      } finally {
        finishWrite?.();
        await flushing;
      }
    },
  );
});
