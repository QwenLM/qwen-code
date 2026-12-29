/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function holdStdout() {
  let finish: (() => void) | undefined;
  Object.defineProperty(process.stdout, 'writableLength', {
    configurable: true,
    value: 1,
  });
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk, callback: unknown) => {
      if (chunk === '' && typeof callback === 'function')
        finish = () => callback();
      return true;
    });
  return { write, finish: () => finish?.() };
}

describe('stdout after a stop during one-shot terminal reporting', () => {
  let exitListeners: Set<(code: number) => void>;
  let stdoutErrorListeners: ReturnType<typeof process.stdout.listeners>;
  beforeEach(() => {
    exitListeners = new Set(process.listeners('exit'));
    stdoutErrorListeners = process.stdout.listeners('error');
  });
  afterEach(() => {
    Reflect.deleteProperty(process.stdout, 'writableLength');
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const listener of process.stdout.listeners('error')) {
      if (!stdoutErrorListeners.includes(listener))
        process.stdout.removeListener('error', listener as () => void);
    }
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
      const { mockConfig, mockSettings, mockLlmClient } =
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
      const once = process.once.bind(process);
      vi.spyOn(process, 'once').mockImplementation((event, listener) =>
        event === 'SIGINT' || event === 'SIGTERM'
          ? process
          : once(event, listener),
      );
      const output = holdStdout();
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
        expect(output.write).toHaveBeenCalledWith('', expect.any(Function));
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
        output.finish();
        await run;
      }
    },
  );

  it.each([
    ['json', 'during recording'],
    ['text', 'during recording'],
    ['stream-json', 'during recording'],
    ['json', 'after the run returns'],
    ['text', 'after the run returns'],
    ['stream-json', 'after the run returns'],
    ['stream-json', 'after a session turn returns'],
  ] as const)(
    'applies the %s wall-clock budget to stdout %s',
    async (format, timing) => {
      vi.resetModules();
      const {
        createNonInteractiveCliTestFixture,
        createStreamFromEvents,
        setupMetricsMock,
      } = await import('./non-interactive-cli.test-support.js');
      const { runNonInteractive } = await import('./nonInteractiveCli.js');
      const { exitAfterStdout } = await import('./utils/flush-stdout.js');
      const { LlmEventType } = await import(
        '@qwen-code/qwen-code-core/core/turn.js'
      );
      const { OutputFormat } = await import(
        '@qwen-code/qwen-code-core/output/types.js'
      );
      const { mockConfig, mockSettings, mockLlmClient } =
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
      const recordingStarted = new Promise<void>((resolve) => {
        vi.mocked(recorder.flush).mockImplementationOnce(() => {
          resolve();
          return recording;
        });
      });

      const abortController = new AbortController();
      const sessionTurn = timing === 'after a session turn returns';
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'Prompt',
        'test',
        {
          abortController,
          sessionTurn: sessionTurn ? true : undefined,
        },
      );
      const expiresDuringRecording = timing === 'during recording';
      try {
        await Promise.race([
          recordingStarted,
          run.then(() => {
            throw new Error('Run finished before the recorder flush started');
          }),
        ]);
        expect(recorder.flush).toHaveBeenCalledOnce();
        if (expiresDuringRecording) await vi.advanceTimersByTimeAsync(1_000);
        expect(abortController.signal.aborted).toBe(expiresDuringRecording);
      } finally {
        releaseRecording();
        await expect(run).resolves.toBe(0);
      }

      vi.spyOn(process, 'once').mockReturnValue(process);
      const output = holdStdout();
      if (!expiresDuringRecording) await vi.advanceTimersByTimeAsync(750);
      const exiting = exitAfterStdout(0).catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(4_900);
        expect(process.exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(450);
        if (sessionTurn) {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(process.exit).not.toHaveBeenCalled();
          output.finish();
        } else {
          expect(process.exit).toHaveBeenCalledExactlyOnceWith(55);
        }
        await expect(exiting).resolves.toMatchObject({
          message: `process.exit(${sessionTurn ? 0 : 55}) called`,
        });
      } finally {
        output.finish();
        await exiting;
      }
    },
  );

  it('allows a maximum wall-clock budget before starting the stdout grace period', async () => {
    vi.resetModules();
    const { exitAfterStdout, setStdoutWallTimeLimit } = await import(
      './utils/flush-stdout.js'
    );
    vi.useFakeTimers();
    vi.spyOn(process, 'once').mockReturnValue(process);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    const output = holdStdout();
    const maxSeconds = 2_147_483;
    setStdoutWallTimeLimit(maxSeconds);
    const exiting = exitAfterStdout(0).catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(maxSeconds * 1_000 + 4_999);
      expect(process.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(process.exit).toHaveBeenCalledExactlyOnceWith(55);
      await expect(exiting).resolves.toMatchObject({
        message: 'process.exit(55) called',
      });
    } finally {
      output.finish();
      await exiting;
    }
  });
});
