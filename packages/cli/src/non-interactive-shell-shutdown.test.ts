/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
  useSharedLoopWithModToolHooks,
} from './non-interactive-cli.test-support.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CronScheduler,
  LlmEventType,
  OutputFormat,
  SendMessageType,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import { SHELL_NOTIFICATION_ID_METADATA } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runNonInteractive } from './nonInteractiveCli.js';
import { runWithSessionStartMessage } from './nonInteractive/session-start-message.js';

const { clear } = vi.hoisted(() => ({ clear: vi.fn() }));
vi.mock('./nonInteractiveCliCommands.js', () => ({
  handleSlashCommand: clear,
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('one-shot Shell shutdown', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;
  let directory: string;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
    setupMetricsMock();
    clear.mockReset();
    directory = mkdtempSync(join(tmpdir(), 'qwen-one-shot-shutdown-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  const answer = () =>
    createStreamFromEvents([{ type: LlmEventType.Content, value: 'Reply.' }]);

  function registerShell(observeExit?: () => Promise<void>) {
    fixture.backgroundShellRegistry.register(
      {
        shellId: 'bg_check',
        command: 'run the check',
        cwd: directory,
        outputPath: join(directory, 'shell.output'),
        status: 'running',
        startTime: Date.now(),
        abortController: new AbortController(),
      },
      observeExit,
    );
  }

  function frames(
    format: OutputFormat.JSON | OutputFormat.STREAM_JSON,
  ): Array<{ type: string; subtype?: string; data?: { task_id?: string } }> {
    const output = fixture.processStdoutSpy.mock.calls
      .map(([text]) => text)
      .join('');
    return format === OutputFormat.JSON
      ? JSON.parse(output)
      : output
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
  }

  async function runAfterStartup(prompt: string, startupReply = answer) {
    const { mockConfig, mockSettings, mockLlmClient, backgroundShellRegistry } =
      fixture;
    const memoryStarted = deferred();
    const memoryFinished = deferred();
    mockLlmClient.getPendingMemoryTaskPromises.mockImplementationOnce(() => {
      memoryStarted.resolve();
      return [memoryFinished.promise];
    });
    mockLlmClient.sendMessageStream.mockImplementationOnce(() => {
      registerShell();
      return startupReply();
    });
    const run = runWithSessionStartMessage(
      runNonInteractive,
      mockConfig,
      mockSettings,
      'Start the check.',
      prompt,
      'startup#0',
    );
    await Promise.race([memoryStarted.promise, run]);
    backgroundShellRegistry.fail('bg_check', 'exited with code 7', Date.now(), {
      exitCode: 7,
      signal: null,
    });
    memoryFinished.resolve();
    return run;
  }

  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON] as const)(
    'keeps Shell events in the startup session when /clear rotates it in %s',
    async (format) => {
      vi.mocked(fixture.mockConfig.getOutputFormat).mockReturnValue(format);
      clear.mockImplementation(async () => {
        vi.mocked(fixture.mockConfig.getSessionId).mockReturnValue(
          'new-session',
        );
        return {
          type: 'message',
          messageType: 'info',
          content: 'Context cleared.',
        };
      });

      expect(await runAfterStartup('/clear')).toBe(0);

      expect(
        frames(format).filter(
          ({ data }: { data?: { task_id?: string } }) =>
            data?.task_id === 'bg_check',
        ),
      ).toMatchObject([
        { subtype: 'task_started', session_id: 'test-session-id' },
        {
          subtype: 'task_notification',
          session_id: 'test-session-id',
          data: { status: 'failed' },
        },
      ]);
      expect(frames(format).at(-1)).toMatchObject({
        type: 'result',
        session_id: 'new-session',
        result: 'Context cleared.',
      });
    },
  );

  it('records the startup Shell notice as part of the admitted prompt', async () => {
    const recordPromptNotification = vi.fn();
    Object.assign(fixture.mockConfig.getChatRecordingService()!, {
      recordPromptNotification,
    });
    fixture.mockLlmClient.sendMessageStream.mockImplementation(
      (_message, _signal, promptId, options) => {
        options.takePendingNotifications?.(promptId);
        return answer();
      },
    );

    expect(await runAfterStartup('Use the check.')).toBe(0);
    expect(recordPromptNotification).toHaveBeenCalledExactlyOnceWith(
      'startup#1',
      [
        {
          text: expect.stringContaining('<exit-code>7</exit-code>'),
          partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_check' },
        },
      ],
      expect.stringContaining('Background shell'),
    );
  });

  it('keeps the Shell identity when it starts a standalone notification turn', async () => {
    const { mockConfig, mockSettings, mockLlmClient, backgroundShellRegistry } =
      fixture;
    mockLlmClient.sendMessageStream.mockImplementationOnce(() => {
      registerShell();
      backgroundShellRegistry.fail(
        'bg_check',
        'exited with code 7',
        Date.now(),
        {
          exitCode: 7,
          signal: null,
        },
      );
      return answer();
    });
    mockLlmClient.sendMessageStream.mockImplementation(answer);

    expect(
      await runNonInteractive(mockConfig, mockSettings, 'Run the check.', 'p1'),
    ).toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      expect.arrayContaining([
        {
          text: expect.stringContaining('<exit-code>7</exit-code>'),
          partMetadata: { [SHELL_NOTIFICATION_ID_METADATA]: 'bg_check' },
        },
      ]),
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ type: SendMessageType.Notification }),
    );
  });

  it.each([
    [OutputFormat.JSON, false],
    [OutputFormat.STREAM_JSON, false],
    [OutputFormat.JSON, true],
    [OutputFormat.STREAM_JSON, true],
    [OutputFormat.TEXT, true],
  ] as const)(
    'keeps the prompt veto as the final outcome in %s (structured=%s)',
    async (format, structured) => {
      const { mockConfig, mockCoreExecuteToolCall, mockLlmClient } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      if (structured) {
        vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
        useSharedLoopWithModToolHooks();
        mockCoreExecuteToolCall.mockResolvedValue({
          callId: 'startup-output',
          responseParts: [{ text: 'OK' }],
        });
      }
      // The startup helper installs its response before the user prompt.
      const userReply = createStreamFromEvents([
        {
          type: LlmEventType.UserPromptSubmitBlocked,
          value: {
            originalPrompt: 'Use the check.',
            reason: 'Declined by hook.',
          },
        },
      ]);
      mockLlmClient.sendMessageStream.mockImplementation((_, __, promptId) =>
        promptId === 'startup#1' ? userReply : answer(),
      );

      const startupReply = structured
        ? () =>
            createStreamFromEvents([
              {
                type: LlmEventType.ToolCallRequest,
                value: {
                  callId: 'startup-output',
                  name: ToolNames.STRUCTURED_OUTPUT,
                  args: { started: true },
                  isClientInitiated: false,
                  prompt_id: 'startup#0',
                },
              },
            ])
        : answer;
      expect(await runAfterStartup('Use the check.', startupReply)).toBe(
        structured ? 1 : 0,
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      if (format === OutputFormat.TEXT) {
        expect(fixture.processStderrSpy).toHaveBeenCalledWith(
          expect.stringContaining('UserPromptSubmit blocked the prompt'),
        );
        return;
      }
      expect(
        frames(format).filter(
          ({ subtype }: { subtype?: string }) =>
            subtype === 'task_notification',
        ),
      ).toMatchObject([{ data: { task_id: 'bg_check', status: 'failed' } }]);
      expect(frames(format).at(-1)).toMatchObject({
        type: 'result',
        terminal_reason: 'user_prompt_blocked',
        is_error: structured,
      });
      expect(frames(format).at(-1)).not.toHaveProperty('structured_result');
    },
  );

  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON] as const)(
    'writes one terminal result when an active scheduled turn is cancelled in %s',
    async (format) => {
      const {
        mockConfig,
        mockSettings,
        mockLlmClient,
        backgroundShellRegistry,
      } = fixture;
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      const scheduler = new CronScheduler();
      const start = vi.spyOn(scheduler, 'start');
      const job = scheduler.create('* * * * *', 'Scheduled check.', true);
      job.lastFiredAt = Date.now() + 10 * 60_000;
      vi.mocked(mockConfig.isCronEnabled).mockReturnValue(true);
      vi.mocked(mockConfig.getCronScheduler).mockReturnValue(scheduler);

      const exit = deferred();
      const modelStarted = deferred();
      const modelCancelled = deferred();
      mockLlmClient.sendMessageStream.mockImplementationOnce(() => {
        registerShell(() => exit.promise);
        return answer();
      });
      mockLlmClient.sendMessageStream.mockImplementation(
        (_, signal: AbortSignal) =>
          (async function* () {
            const cancelled = new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            modelStarted.resolve();
            await cancelled;
            modelCancelled.resolve();
            yield { type: LlmEventType.UserCancelled };
          })(),
      );
      const run = runNonInteractive(mockConfig, mockSettings, 'Prompt', 'run');
      void run.catch(() => {});
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      const slot = job.lastFiredAt + 120_000;
      scheduler.tick(new Date(slot - (slot % 60_000) + 59_000));
      await modelStarted.promise;

      process.emit('SIGTERM', 'SIGTERM');
      await modelCancelled.promise;
      await vi.waitFor(() =>
        expect(backgroundShellRegistry.isClosed).toBe(true),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      backgroundShellRegistry.complete('bg_check', 0, Date.now());
      exit.resolve();
      await expect(run).rejects.toThrow('process.exit(143) called');

      expect(
        frames(format).filter(
          ({ type }: { type: string }) => type === 'result',
        ),
      ).toMatchObject([{ terminal_reason: 'cancelled' }]);
      expect(frames(format).at(-1)).toMatchObject({ type: 'result' });
    },
  );
});
